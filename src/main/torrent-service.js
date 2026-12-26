import EventEmitter from 'node:events'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import WebTorrent from 'webtorrent'
import parseTorrent from 'parse-torrent'
import mime from 'mime'
import { decodeSubtitleText, detectSubtitleFormat, isSubtitleFile, languageFromName, languageLabel, normalizeLanguage } from './subtitles.js'

const STATE_VERSION = 1
const STREAM_READ_AHEAD = 4 * 1024 * 1024
const STREAM_READ_AHEAD_STEP = 1024 * 1024
const PEER_RETRY_DELAY_MS = 60 * 1000
const TRACKER_RETRY_DELAY_MS = 15 * 60 * 1000
const QUEUE_READY_GRACE_MS = 15 * 1000
const MAX_SNAPSHOT_FILES = 500

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
const OPENSUBTITLES_BASE = 'https://opensubtitles-v3.strem.io'

const STREAMABLE_VIDEO_EXTENSIONS = new Set([
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'ogm'
])

const OTHER_VIDEO_EXTENSIONS = new Set([
  'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'm2ts', '3gp', '3g2', 'vob'
])

const AUDIO_EXTENSIONS = new Set([
  'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'oga', 'opus', 'wma'
])

// Chromium (and therefore Electron) ships no decoder for these audio codecs.
// Files that use one of them play with silent audio unless the track is
// converted to AAC first.
const DIRECT_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac'])
const UNSUPPORTED_VIDEO_CODECS = new Set(['hevc', 'mpeg4', 'mpeg2video', 'vc1', 'wmv3', 'h263'])
const POSTER_HOSTS = new Set(['images.metahub.space', 's4.anilist.co'])
const SUBTITLE_HOSTS = ['strem.io', 'opensubtitles.org', 'opensubtitles.com']

function isAllowedSubtitleUrl (value) {
  try {
    const url = new URL(String(value))
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const host = url.hostname.toLowerCase()
    return SUBTITLE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`))
  } catch {
    return false
  }
}

function needsVideoTranscode (probe, fileName = '') {
  if (probe?.videoCodec) return UNSUPPORTED_VIDEO_CODECS.has(probe.videoCodec)
  return /(?:^|[^a-z0-9])(?:x265|h[ ._-]?265|hevc)(?:$|[^a-z0-9])/i.test(fileName)
}

function needsAudioConversion (probe, fileName) {
  // Matroska audio support varies between Electron builds. Produce an AAC
  // MP4 for these files even when the underlying audio codec is familiar.
  if (!probe) return true
  if (!probe.audioCodec) return true
  const extension = extensionOf(fileName)
  if (extension === 'webm') return !['opus', 'vorbis'].includes(probe.audioCodec)
  if (['mp4', 'm4v'].includes(extension)) return !['aac', 'mp3'].includes(probe.audioCodec)
  return true
}

function needsLocalTranscode (probe, fileName) {
  // Electron on Linux can play AV1/Opus Matroska directly. Serving the
  // original file preserves byte ranges and avoids restarting ffmpeg on seek.
  if (process.platform === 'linux' && extensionOf(fileName) === 'mkv' &&
      probe?.videoCodec === 'av1' && probe?.audioCodec === 'opus') return false
  return needsAudioConversion(probe, fileName) || needsVideoTranscode(probe, fileName)
}

const FFMPEG_BINARY_NAME = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
const FFMPEG_PLATFORM_DIR = `${process.platform}-${process.arch}`

function findOnPath (name) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * ffmpeg is bundled in vendor/ffmpeg/<platform>-<arch>. Packaged builds copy
 * it to resources/vendor (outside app.asar) so it can be executed.
 */
function resolveFfmpegPath () {
  const candidates = [
    process.env.STREAMI_FFMPEG,
    process.resourcesPath ? path.join(process.resourcesPath, 'vendor', 'ffmpeg', FFMPEG_PLATFORM_DIR, FFMPEG_BINARY_NAME) : null,
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'vendor', 'ffmpeg', FFMPEG_PLATFORM_DIR, FFMPEG_BINARY_NAME)
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return findOnPath(FFMPEG_BINARY_NAME)
}

// Trackers are added to every non-private torrent so magnets with a short or
// outdated tracker list still find peers. Both UDP and HTTP(S) trackers are
// included: UDP is faster where it is allowed, but some networks block it (and
// DHT with it), so TCP-based HTTP(S) trackers are the only way to find peers
// there. In testing on such a network, HTTP trackers returned peers in ~1-2 s,
// where the UDP-only list took ~12-14 s to start finding peers.
const DEFAULT_TRACKERS = [
  // UDP trackers
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://tracker.dler.org:6969/announce',
  'udp://tracker1.bt.moack.co.kr:80/announce',
  'udp://open.tracker.cl:1337/announce',
  'udp://tracker.nyaa.net:6969/announce',
  // HTTP(S) trackers (TCP). Keep this list short: every extra host adds a
  // DNS lookup and request, and slow or dead ones can delay the live trackers.
  'http://tracker.opentrackr.org:1337/announce',
  'https://tracker.opentrackr.org:443/announce',
  'http://tracker.nyaa.net:6969/announce',
  'http://tracker.dler.org:6969/announce',
  'http://open.tracker.cl:1337/announce'
]

function extensionOf (name) {
  const match = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''))
  return match ? match[1].toLowerCase() : ''
}

export function isVideoFile (name) {
  const ext = extensionOf(name)
  return STREAMABLE_VIDEO_EXTENSIONS.has(ext) || OTHER_VIDEO_EXTENSIONS.has(ext)
}

export function isStreamableVideo (name) {
  return STREAMABLE_VIDEO_EXTENSIONS.has(extensionOf(name))
}

function isAudioFile (name) {
  return AUDIO_EXTENSIONS.has(extensionOf(name))
}

function isMediaFile (name) {
  return isVideoFile(name) || isAudioFile(name)
}

export function displayTitle (fileName) {
  const base = String(fileName || '').replace(/\.[^.]+$/, '')
  const pretty = base.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim()
  return pretty || String(fileName || 'Untitled')
}

function cleanMessage (error, fallback = 'Something went wrong.') {
  const raw = typeof error === 'string' ? error : error?.message
  if (!raw) return fallback
  return String(raw).replace(/^Error:\s*/i, '').slice(0, 300)
}

function clamp01 (value) {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

function stemOf (name) {
  return String(name || '').replace(/\.[^.]+$/, '')
}

function parseEpisodeName (name) {
  const match = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?=[^a-z0-9]|$)/i.exec(String(name || ''))
  if (!match) return null
  return { season: Number(match[1]), episode: Number(match[2]) }
}

/**
 * Like parseEpisodeName, but also understands anime-style numbering
 * ("[Group] Show - 05 [1080p].mkv") as season 1.
 */
function episodeFromHint (name) {
  const known = parseEpisodeName(name)
  if (known) return known
  const text = String(name || '').replace(/\.[a-z0-9]{2,5}$/i, '')
  const xMatch = /(?:^|[^0-9])(\d{1,2})x(\d{1,2})(?=[^0-9]|$)/i.exec(text)
  if (xMatch) return { season: Number(xMatch[1]), episode: Number(xMatch[2]) }
  const dash = /(?:^|[\s._-])-\s*(\d{1,3})(?:\D|$)/.exec(text)
  return dash ? { season: 1, episode: Number(dash[1]) } : null
}

function sanitizeFileName (value) {
  return String(value || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 120)
}

/** "Game of Thrones" + S1E2 + ".mkv" -> "Game of Thrones S01E02.mkv" */
function episodeFileName (seriesTitle, season, episode, extension = '') {
  const title = sanitizeFileName(seriesTitle) || 'Episode'
  const tag = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
  return `${title} ${tag}${extension}`
}

/** Seek offset for a transcode request, clamped to a sane range. */
function parseStartOffset (value) {
  const start = Number(value)
  if (!Number.isFinite(start) || start <= 0) return 0
  return Math.min(start, 24 * 60 * 60)
}

/** Audio stream ordinal for a transcode request (0 = default track). */
function parseAudioIndex (value) {
  const index = Number(value)
  if (!Number.isInteger(index) || index < 0) return 0
  return Math.min(index, 63)
}

function normalizeTitle (value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

const RELEASE_NOISE = /\b(2160p|1080p|720p|480p|4k|uhd|webrip|web|dl|bluray|blu|ray|brrip|bdrip|hdtv|dvdrip|remux|x264|x265|h264|h265|hevc|av1|aac|ac3|eac3|ddp|dd|10bit|8bit|hdr|dv|dolby|vision|atmos|proper|repack|extended|unrated|multi|dual|subs|eng|ita|ger|fre|spa)\b/gi

function firstMarkerIndex (text, regex) {
  const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`)
  let match
  while ((match = global.exec(text)) !== null) {
    if (match.index > 0) return match.index
    global.lastIndex = Math.max(global.lastIndex, 1)
  }
  return -1
}

function titleCandidates (hint) {
  const raw = String(hint || '').replace(/\.[a-z0-9]{2,5}$/i, '')
  const sxeMatch = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?=[^a-z0-9]|$)/i.exec(raw) ||
    /(?:^|[^0-9])(\d{1,2})x(\d{1,2})(?=[^0-9]|$)/i.exec(raw)
  const yearMatch = /(?:^|[^0-9])((?:19|20)\d{2})(?=[^0-9]|$)/.exec(raw)

  // Bracket groups are release tags ("[SubsPlease]", "(1080p)"), not titles.
  const text = raw.replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ')
  const dashMatch = /(?:^|[\s._-])-\s*(\d{1,3})(?=\D|$)/.exec(text)

  // Cut the title at the first season/episode/year marker that leaves a title.
  const cuts = [
    firstMarkerIndex(text, /(?:^|[^a-z0-9])s\d{1,2}[\s._-]*e\d{1,2}(?=[^a-z0-9]|$)/i),
    firstMarkerIndex(text, /(?:^|[^0-9])\d{1,2}x\d{1,2}(?=[^0-9]|$)/i),
    firstMarkerIndex(text, /(?:^|[^a-z0-9])s\d{1,2}(?=[^a-z0-9]|$)/i),
    firstMarkerIndex(text, /(?:^|[^a-z0-9])e\d{1,2}(?=[^a-z0-9]|$)/i),
    firstMarkerIndex(text, /(?:^|[\s._-])-\s*\d{1,3}(?=\D|$)/),
    firstMarkerIndex(text, /(?:^|[^0-9])(?:19|20)\d{2}(?=[^0-9]|$)/)
  ].filter((index) => index > 0)
  const cut = cuts.length ? Math.min(...cuts) : text.length

  let title = text.slice(0, cut).replace(/[._]+/g, ' ')
  title = title
    .replace(RELEASE_NOISE, ' ')
    .replace(/\b(s\d{1,2}e\d{1,2}|s\d{1,2}(?:[- ]?s\d{1,2})?|e\d{1,2})\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  const episode = sxeMatch
    ? { season: Number(sxeMatch[1]), episode: Number(sxeMatch[2]) }
    : dashMatch
      ? { season: 1, episode: Number(dashMatch[1]) }
      : null

  return { title, year: yearMatch?.[1] || null, episode }
}

function tokenizeRelease (value) {
  return new Set(normalizeTitle(value).split(' ').filter((token) => token.length >= 3))
}

function httpError (statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * Parse a single HTTP byte range.
 * Returns { start, end } when the range can be served, { unsatisfiable: true }
 * when the range is valid but lies outside the file (the caller should answer
 * 416), and null when the Range header should be ignored and the full file
 * served (malformed header, unknown unit, or multiple ranges).
 */
export function parseRangeHeader (header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!match) return null

  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null

  if (rawStart === '') {
    const suffixLength = Number(rawEnd)
    if (!Number.isSafeInteger(suffixLength)) return null
    if (suffixLength <= 0 || size <= 0) return { unsatisfiable: true }
    return { start: Math.max(size - suffixLength, 0), end: size - 1 }
  }

  const start = Number(rawStart)
  if (!Number.isSafeInteger(start)) return null
  const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
  if (!Number.isSafeInteger(end)) return null
  if (start >= size || start > end) return { unsatisfiable: true }
  return { start, end }
}

export class TorrentService extends EventEmitter {
  constructor ({ dataDir, downloadDir, appVersion = '1.0.0', metadataTimeoutMs = 45000, maxActiveDownloads = 2, fetchImpl = globalThis.fetch }) {
    super()
    this.dataDir = path.resolve(dataDir)
    this.downloadDir = path.resolve(downloadDir)
    this.metadataTimeoutMs = metadataTimeoutMs
    this.maxActiveDownloads = Math.max(1, Math.floor(Number(maxActiveDownloads)) || 2)
    this._fetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
    this.torrentsDir = path.join(this.dataDir, 'torrents')
    this.transcodesDir = path.join(this.dataDir, 'transcodes')
    this.stateFile = path.join(this.dataDir, 'state.json')
    this.probeCacheFile = path.join(this.dataDir, 'probe-cache.json')
    this.appVersion = appVersion
    this._ffmpegPath = resolveFfmpegPath()
    this._probeCache = new Map()
    this._probeStore = new Map()
    this._probeSaveChain = Promise.resolve()
    this._subtitleCache = new Map()
    this._onlineSubtitles = new Map()
    this._transcodeJobs = new Map()
    this._existsCache = new Map()
    this._fileProgressCache = new WeakMap()

    this.state = { version: STATE_VERSION, downloads: [], library: [], streamProgress: {}, savedTitles: [] }
    this.sessions = new Map()
    this.client = null
    this._server = null
    this._mediaBase = null
    this._token = crypto.randomBytes(18).toString('hex')
    this._updateTimer = null
    this._updateScheduled = false
    this._lastUpdateAt = 0
    this._activeMediaRequests = 0
    this._saveChain = Promise.resolve()
    this._destroyed = false
  }

  // ---------------------------------------------------------------- lifecycle

  async init () {
    await fs.mkdir(this.downloadDir, { recursive: true })
    await fs.mkdir(this.torrentsDir, { recursive: true })
    await fs.mkdir(this.transcodesDir, { recursive: true })
    await this._loadState()
    await this._loadProbeCache()
    this._pruneLibrary()
    await this._startMediaServer()

    // uTP stays disabled: WebTorrent prefers uTP for every IPv4 peer, and a
    // failed uTP connect is supposed to be retried over TCP, but measured on
    // this machine a TCP-only peer never connected at all with uTP on (0 peers
    // after 20 s) while it connected in ~0.1 s with uTP off. Plain TCP keeps
    // peer discovery and DHT healthy.
    this.client = new WebTorrent({
      maxConns: 80,
      utp: false,
      tracker: { announce: DEFAULT_TRACKERS }
    })
    this.client.on('error', (error) => this._onClientError(error))

    // While data is moving (or metadata is pending) update every second; when
    // torrents are idle a slower cadence is plenty and saves IPC work.
    this._updateTimer = setInterval(() => {
      if (this.sessions.size === 0) return
      const busy = [...this.sessions.values()].some((session) =>
        !session.ready || session.download?.status === 'downloading'
      ) || this._activeMediaRequests > 0
      if (busy || Date.now() - this._lastUpdateAt >= 4000) this._queueUpdate()
    }, 1000)

    for (const record of [...this.state.downloads]) {
      await this._resumeRecord(record)
    }

    await this._saveState()
    this._pumpDownloads()
    this._queueUpdate()
  }

  async destroy () {
    if (this._destroyed) return

    const client = this.client
    const sessions = [...this.sessions.values()]

    // Stream-only torrents write cache pieces to disk. Remove that cache on exit.
    // Never remove data when a saved Library file belongs to the same torrent.
    if (client) {
      for (const session of sessions) {
        this._clearMetadataTimeout(session)
        if (session.removed || !session.torrent || session.torrent.destroyed) continue
        const hasDownload = Boolean(session.download)
        const hasLibrary = this.state.library.some((entry) => entry.infoHash === session.infoHash)
        if (!hasDownload && !hasLibrary) {
          try {
            await client.remove(session.torrent, { destroyStore: true })
          } catch (error) {
            this._logError('cleanup failed', error)
          }
        }
        session.removed = true
      }
    }

    this._destroyed = true
    clearInterval(this._updateTimer)
    this.sessions.clear()

    if (this._server) {
      const server = this._server
      this._server = null
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }

    if (client) {
      this.client = null
      await new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, 5000)
        try {
          client.destroy(finish)
        } catch {
          finish()
        }
      })
    }

    await this._saveChain.catch(() => {})
    await this._probeSaveChain.catch(() => {})
  }

  // ---------------------------------------------------------------- state store

  _normalizeSavedTitle (item) {
    if (!item || typeof item !== 'object') return null
    const mediaType = String(item.mediaType || '')
    if (!['movie', 'series', 'anime'].includes(mediaType)) return null
    const id = String(item.id || '')
    if (mediaType === 'anime' ? !/^\d+$/.test(id) : !/^tt\d{5,}$/.test(id)) return null
    const title = String(item.title || item.name || '').trim().slice(0, 200)
    if (!title) return null
    let poster = null
    if (typeof item.poster === 'string') {
      try {
        const url = new URL(item.poster)
        if (url.protocol === 'https:' && POSTER_HOSTS.has(url.hostname.toLowerCase())) {
          poster = url.toString().slice(0, 500)
        }
      } catch {}
    }
    return {
      id,
      mediaType,
      title,
      year: String(item.year || '').trim().slice(0, 20),
      poster
    }
  }

  async toggleSavedTitle (item, list) {
    if (list !== 'watchlist' && list !== 'favorite') throw new Error('Unknown saved list.')
    const normalized = this._normalizeSavedTitle(item)
    if (!normalized) throw new Error('This title cannot be saved.')
    const existing = this.state.savedTitles.find((entry) => entry.id === normalized.id && entry.mediaType === normalized.mediaType)
    if (existing) {
      existing[list] = !existing[list]
      existing.title = normalized.title
      existing.year = normalized.year || existing.year
      existing.poster = normalized.poster || existing.poster
      if (!existing.watchlist && !existing.favorite) {
        this.state.savedTitles = this.state.savedTitles.filter((entry) => entry !== existing)
      }
    } else {
      this.state.savedTitles.push({
        ...normalized,
        watchlist: list === 'watchlist',
        favorite: list === 'favorite',
        addedAt: new Date().toISOString()
      })
    }
    await this._saveState()
    this._queueUpdate()
    return { savedTitles: this.state.savedTitles }
  }

  async _loadState () {
    const fresh = { version: STATE_VERSION, downloads: [], library: [], streamProgress: {}, savedTitles: [] }
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') throw new Error('Invalid state file')

      const downloads = Array.isArray(parsed.downloads)
        ? parsed.downloads.filter((item) => item && typeof item.infoHash === 'string' && Array.isArray(item.fileIndices))
        : []
      const library = Array.isArray(parsed.library)
        ? parsed.library
          .filter((item) => item && typeof item.id === 'string' && typeof item.relativePath === 'string' && typeof item.infoHash === 'string')
          .map((item) => {
            const position = Number(item.progress)
            const duration = Number(item.duration)
            return {
              ...item,
              progress: Number.isFinite(position) && position > 0 ? position : null,
              duration: Number.isFinite(duration) && duration > 0 ? duration : null,
              lastPlayedAt: typeof item.lastPlayedAt === 'string' ? item.lastPlayedAt : null
            }
          })
        : []
      const streamProgress = {}
      if (parsed.streamProgress && typeof parsed.streamProgress === 'object' && !Array.isArray(parsed.streamProgress)) {
        for (const [key, value] of Object.entries(parsed.streamProgress)) {
          if (!/^[^:]+:\d+$/.test(key) || !value || typeof value !== 'object') continue
          const position = Number(value.position)
          if (!Number.isFinite(position) || position <= 0) continue
          const duration = Number(value.duration)
          streamProgress[key] = {
            position,
            duration: Number.isFinite(duration) && duration > 0 ? duration : null,
            updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : new Date().toISOString()
          }
        }
      }

      const savedTitles = []
      if (Array.isArray(parsed.savedTitles)) {
        const seen = new Set()
        for (const item of parsed.savedTitles) {
          const normalized = this._normalizeSavedTitle(item)
          if (!normalized) continue
          const watchlist = Boolean(item.watchlist)
          const favorite = Boolean(item.favorite)
          if (!watchlist && !favorite) continue
          const key = `${normalized.mediaType}:${normalized.id}`
          if (seen.has(key)) continue
          seen.add(key)
          savedTitles.push({
            ...normalized,
            watchlist,
            favorite,
            addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString()
          })
        }
      }

      this.state = { version: STATE_VERSION, downloads, library, streamProgress, savedTitles }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this._logError('could not read saved state, starting fresh', error)
        try {
          await fs.rename(this.stateFile, `${this.stateFile}.broken-${Date.now()}`)
        } catch {}
      }
      this.state = fresh
    }
  }

  _pruneLibrary () {
    const kept = []
    for (const entry of this.state.library) {
      const absolutePath = this._entryAbsolutePath(entry)
      if (absolutePath && existsSync(absolutePath)) {
        kept.push(entry)
      } else {
        this._log('removing missing library entry', entry.localPath || entry.relativePath)
        delete this.state.streamProgress[`${entry.infoHash}:${entry.fileIndex}`]
      }
    }
    this.state.library = kept
  }

  /**
   * existsSync per Library entry on every snapshot (twice a second while a
   * torrent is active) is real blocking I/O on the main process. Cache the
   * result briefly; Library changes go through this service, which
   * invalidates the entry when it deletes a file.
   */
  _fileExists (relativePath) {
    const cached = this._existsCache.get(relativePath)
    if (cached && Date.now() - cached.at < 5000) return cached.exists
    const absolutePath = this._absForRelative(relativePath)
    const exists = Boolean(absolutePath && existsSync(absolutePath))
    this._existsCache.set(relativePath, { exists, at: Date.now() })
    return exists
  }

  _saveState () {
    this._saveChain = this._saveChain.then(async () => {
      try {
        await fs.mkdir(this.dataDir, { recursive: true })
        const tempFile = `${this.stateFile}.${process.pid}.tmp`
        await fs.writeFile(tempFile, JSON.stringify(this.state, null, 2), 'utf8')
        await fs.rename(tempFile, this.stateFile)
      } catch (error) {
        this._logError('could not save state', error)
      }
    })
    return this._saveChain
  }

  // Codec probe results never change for the same media, so they are cached
  // across sessions: replaying a torrent does not need to spawn ffmpeg again.

  async _loadProbeCache () {
    try {
      const raw = await fs.readFile(this.probeCacheFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [key, value] of Object.entries(parsed)) {
        if (!value || typeof value !== 'object' || typeof value.needsAudioTranscode !== 'boolean') continue
        // Older cache entries predate duration tracking. Probe them again
        // instead of keeping a permanently unknown playback timeline.
        if (!Object.hasOwn(value, 'duration')) continue
        if (!Array.isArray(value.audios)) continue
        const result = {
          videoCodec: value.videoCodec || null,
          audioCodec: value.audioCodec || null,
          needsAudioTranscode: value.needsAudioTranscode,
          duration: Number.isFinite(value.duration) ? value.duration : null,
          audios: Array.isArray(value.audios) ? value.audios : [],
          subtitles: Array.isArray(value.subtitles) ? value.subtitles : []
        }
        this._probeStore.set(key, result)
        this._probeCache.set(key, Promise.resolve(result))
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') this._logError('could not read probe cache', error)
    }
  }

  _rememberProbe (cacheKey, value) {
    if (!cacheKey || !value) return
    this._probeStore.delete(cacheKey)
    this._probeStore.set(cacheKey, value)
    while (this._probeStore.size > 1000) {
      const oldest = this._probeStore.keys().next().value
      this._probeStore.delete(oldest)
    }
    this._saveProbeCache()
  }

  _saveProbeCache () {
    this._probeSaveChain = this._probeSaveChain.then(async () => {
      try {
        await fs.mkdir(this.dataDir, { recursive: true })
        const tempFile = `${this.probeCacheFile}.${process.pid}.tmp`
        await fs.writeFile(tempFile, JSON.stringify(Object.fromEntries(this._probeStore)), 'utf8')
        await fs.rename(tempFile, this.probeCacheFile)
      } catch (error) {
        this._logError('could not save probe cache', error)
      }
    })
  }

  _updateDownloadRecord (session) {
    const download = session.download
    if (!download) return

    const torrent = session.torrent
    if (torrent && !torrent.destroyed && torrent.ready) {
      download.filesMeta = download.fileIndices
        .map((index) => {
          const file = torrent.files[index]
          return file ? { index, fileName: file.name, relativePath: file.path, length: file.length } : null
        })
        .filter(Boolean)
    }

    const record = {
      infoHash: session.infoHash,
      name: session.name,
      status: download.status,
      startedAt: download.startedAt,
      queuedAt: download.queuedAt || download.startedAt,
      fileIndices: [...download.fileIndices],
      filesMeta: download.filesMeta || [],
      entity: session.entity || null
    }

    const index = this.state.downloads.findIndex((item) => item.infoHash === session.infoHash)
    if (index >= 0) this.state.downloads[index] = record
    else this.state.downloads.push(record)
  }

  // ---------------------------------------------------------------- media server

  async _startMediaServer () {
    await new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        this._handleMediaRequest(req, res).catch((error) => {
          this._logError('media request crashed', error)
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end()
        })
      })
      this._server = server
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        const address = server.address()
        this._mediaBase = `http://127.0.0.1:${address.port}/${this._token}`
        resolve()
      })
    })
  }

  async _handleMediaRequest (req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method not allowed')
      return
    }

    let url
    try {
      url = new URL(req.url, 'http://127.0.0.1')
    } catch {
      this._plainResponse(res, 400, 'Bad request')
      return
    }

    const prefix = `/${this._token}/`
    if (!url.pathname.startsWith(prefix)) {
      this._plainResponse(res, 404, 'Not found')
      return
    }

    const route = url.pathname.slice(prefix.length)

    try {
      if (route.startsWith('transcode/torrent/')) {
        const parts = route.slice('transcode/torrent/'.length).split('/')
        if (parts.length !== 2) throw httpError(404, 'Not found')

        const infoHash = decodeURIComponent(parts[0])
        const fileIndex = Number(decodeURIComponent(parts[1]))
        const session = this.sessions.get(infoHash)
        const torrent = session?.torrent

        if (!session || session.removed || !session.ready || !torrent || torrent.destroyed) {
          throw httpError(404, 'This torrent is not available.')
        }
        if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= torrent.files.length) {
          throw httpError(404, 'This file is not in the torrent.')
        }
        if (!this._ffmpegPath) {
          throw httpError(500, 'Audio conversion is not available.')
        }

        const sourceUrl = `${this._mediaBase}/torrent/${session.infoHash}/${fileIndex}`
        const start = parseStartOffset(url.searchParams.get('start'))
        const audioIndex = parseAudioIndex(url.searchParams.get('audio'))
        await this._serveTranscodedStream(req, res, sourceUrl, null, url.searchParams.get('video') === '1', start, audioIndex)
        return
      }

      if (route.startsWith('torrent/')) {
        const parts = route.slice('torrent/'.length).split('/')
        if (parts.length !== 2) throw httpError(404, 'Not found')

        const infoHash = decodeURIComponent(parts[0])
        const fileIndex = Number(decodeURIComponent(parts[1]))
        const session = this.sessions.get(infoHash)
        const torrent = session?.torrent

        if (!session || session.removed || !session.ready || !torrent || torrent.destroyed) {
          throw httpError(404, 'This torrent is not available.')
        }
        if (!Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= torrent.files.length) {
          throw httpError(404, 'This file is not in the torrent.')
        }

        const file = torrent.files[fileIndex]
        await this._serveStream(req, res, {
          length: file.length,
          contentType: file.type || 'application/octet-stream',
          createStream: (options) => this._createTorrentStream(torrent, file, options)
        })
        return
      }

      if (route.startsWith('poster/')) {
        const id = decodeURIComponent(route.slice('poster/'.length))
        const entry = this.state.library.find((item) => item.id === id)
        const posterPath = entry?.posterPath ? this._absForRelative(entry.posterPath) : null
        if (!posterPath) throw httpError(404, 'Not found.')

        let stat
        try {
          stat = await fs.stat(posterPath)
        } catch {
          throw httpError(404, 'Not found.')
        }
        if (!stat.isFile()) throw httpError(404, 'Not found.')

        await this._serveStream(req, res, {
          length: stat.size,
          contentType: mime.getType(posterPath) || 'image/jpeg',
          createStream: (options) => createReadStream(posterPath, options)
        })
        return
      }

      if (route.startsWith('local/')) {
        const id = decodeURIComponent(route.slice('local/'.length))
        const entry = this.state.library.find((item) => item.id === id)
        if (!entry) throw httpError(404, 'This video is not in your Library.')

        const absolutePath = this._entryAbsolutePath(entry)
        if (!absolutePath) throw httpError(404, 'File not found.')

        let stat
        try {
          stat = await fs.stat(absolutePath)
        } catch {
          throw httpError(404, 'File not found.')
        }
        if (!stat.isFile()) throw httpError(404, 'File not found.')

        // Library files are complete on disk. An unsupported audio track is
        // streamed through ffmpeg as fragmented MP4 (progressive start) while a
        // copy is cached in transcodes/; later plays use the cached file with
        // full range/seeking support. Selecting a non-default audio track also
        // forces a transcode so ffmpeg can map that track.
        const probe = await this._probeMedia(absolutePath, `local:${entry.id}:${stat.size}:${stat.mtimeMs}`)
        const convertVideo = needsVideoTranscode(probe, entry.fileName)
        const start = parseStartOffset(url.searchParams.get('start'))
        const requestedAudio = parseAudioIndex(url.searchParams.get('audio'))
        const audioCount = Array.isArray(probe?.audios) ? probe.audios.length : 0
        const audioIndex = requestedAudio > 0 && requestedAudio < audioCount ? requestedAudio : 0
        const forceAudioTranscode = audioIndex > 0
        if (forceAudioTranscode && !this._ffmpegPath) {
          throw httpError(500, 'Audio track selection is not available.')
        }
        if ((needsLocalTranscode(probe, entry.fileName) || forceAudioTranscode) && this._ffmpegPath) {
          const cached = this._transcodeCachePath(entry, convertVideo, audioIndex, stat)
          if (start === 0 && existsSync(cached)) {
            const cachedStat = await fs.stat(cached).catch(() => null)
            if (cachedStat?.isFile()) {
              await this._serveStream(req, res, {
                length: cachedStat.size,
                contentType: 'video/mp4',
                createStream: (options) => createReadStream(cached, options)
              })
              return
            }
          }
          await this._serveTranscodedStream(req, res, absolutePath, start === 0 ? cached : null, convertVideo, start, audioIndex)
          return
        }

        await this._serveStream(req, res, {
          length: stat.size,
          contentType: mime.getType(entry.fileName) || 'application/octet-stream',
          createStream: (options) => createReadStream(absolutePath, options)
        })
        return
      }

      throw httpError(404, 'Not found')
    } catch (error) {
      const status = error?.statusCode || (error instanceof URIError ? 400 : 500)
      if (!res.headersSent) {
        const message = status === 404 ? 'Not found' : status === 400 ? 'Bad request' : 'Playback error'
        this._plainResponse(res, status, message)
      } else {
        res.destroy()
      }
      if (status >= 500) this._logError('media request failed', error)
    }
  }

  _plainResponse (res, status, message) {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store'
    })
    res.end(message)
  }

  _createTorrentStream (torrent, file, { start, end }) {
    const stream = file.createReadStream({ start, end })
    if (file.done || !torrent.pieceLength || !file.length) return stream

    let position = start
    let nextUpdate = start
    const prioritizeAhead = () => {
      if (torrent.destroyed || position > end || position < 0) return
      const first = Math.floor((file.offset + position) / torrent.pieceLength)
      const lastByte = Math.min(end, position + STREAM_READ_AHEAD - 1)
      const last = Math.floor((file.offset + lastByte) / torrent.pieceLength)
      torrent.critical(first, last)
      nextUpdate = position + STREAM_READ_AHEAD_STEP
    }

    // WebTorrent normally marks only a couple of pieces critical. Keep a
    // bounded window ahead of the reader to help slow pieces get replaced.
    prioritizeAhead()
    stream.on('data', (chunk) => {
      position += chunk.length
      if (position >= nextUpdate) prioritizeAhead()
    })
    return stream
  }

  async _serveStream (req, res, { length, contentType, createStream }) {
    if (length === 0) {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': '0',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      })
      res.end()
      return
    }

    let start = 0
    let end = length - 1
    let partial = false

    if (req.headers.range) {
      const range = parseRangeHeader(req.headers.range, length)
      if (range?.unsatisfiable) {
        res.writeHead(416, {
          'Content-Range': `bytes */${length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }
      // A null result means the Range header is malformed or asks for
      // multiple ranges. Per HTTP, ignore it and send the full file instead.
      if (range) {
        start = range.start
        end = range.end
        partial = true
      }
    }

    const headers = {
      'Content-Type': contentType,
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    }
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${length}`

    res.writeHead(partial ? 206 : 200, headers)
    if (req.method === 'HEAD') {
      res.end()
      return
    }

    let stream
    try {
      stream = createStream({ start, end })
    } catch (error) {
      this._logError('could not open stream', error)
      res.destroy()
      return
    }

    let closed = false
    this._activeMediaRequests += 1
    const cleanup = () => {
      if (closed) return
      closed = true
      this._activeMediaRequests = Math.max(0, this._activeMediaRequests - 1)
      if (stream && typeof stream.destroy === 'function') stream.destroy()
    }

    res.on('close', cleanup)
    req.on('aborted', cleanup)
    stream.on('error', (error) => {
      this._logError('stream error', error)
      cleanup()
      if (!res.writableEnded) res.destroy()
    })
    stream.pipe(res)
  }

  // ------------------------------------------------------- audio conversion

  /**
   * Ask ffmpeg what codecs a file uses. Results are cached per file so the
   * player only pays for one probe. Returns null when probing fails.
   */
  _probeMedia (input, cacheKey, timeoutMs = cacheKey?.startsWith('torrent:') ? 5000 : 15000) {
    if (cacheKey && this._probeCache.has(cacheKey)) return this._probeCache.get(cacheKey)

    const promise = new Promise((resolve) => {
      const ffmpeg = this._ffmpegPath
      if (!ffmpeg) return resolve(null)

      const child = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-i', input], { stdio: ['ignore', 'ignore', 'pipe'] })
      let output = ''
      let settled = false

      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { child.kill('SIGKILL') } catch {}
        if (value) this._rememberProbe(cacheKey, value)
        // A failed probe must not be cached: the same file may probe fine once
        // more pieces are available.
        else if (cacheKey) this._probeCache.delete(cacheKey)
        resolve(value)
      }

      // A remote torrent may take a long time to deliver its headers. Let
      // playback try the original stream after a short probe, and retry the
      // probe on the next play if no codec information was obtained.
      const timer = setTimeout(() => finish(null), timeoutMs)
      child.stderr.on('data', (chunk) => {
        output += chunk.toString()
        if (output.length > 200000) output = output.slice(-100000)
      })
      child.on('error', () => finish(null))
      child.on('close', () => {
        const streams = [...output.matchAll(/Stream #\d+:(\d+)(?:\[[^\]]+\])?(?:\(([^)]+)\))?: (Video|Audio|Subtitle): ([a-zA-Z0-9_]+)/g)]
          .map((match) => ({
            index: Number(match[1]),
            language: match[2] || null,
            kind: match[3].toLowerCase(),
            codec: match[4].toLowerCase()
          }))
        const video = streams.find((stream) => stream.kind === 'video')
        const audio = streams.find((stream) => stream.kind === 'audio')
        const audios = streams
          .filter((stream) => stream.kind === 'audio')
          .map((stream, ordinal) => ({ ordinal, codec: stream.codec, language: stream.language }))
        const subtitles = streams
          .filter((stream) => stream.kind === 'subtitle')
          .map((stream, ordinal) => ({ ordinal, codec: stream.codec, language: stream.language }))
        if (!video && !audio && !subtitles.length) return finish(null)
        const durationMatch = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(output)
        const duration = durationMatch
          ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
          : null
        finish({
          videoCodec: video?.codec || null,
          audioCodec: audio?.codec || null,
          needsAudioTranscode: Boolean(audio && !DIRECT_AUDIO_CODECS.has(audio.codec)),
          duration,
          audios,
          subtitles
        })
      })
    })

    if (cacheKey) {
      this._probeCache.set(cacheKey, promise)
      promise.then((result) => {
        if (!result && this._probeCache.get(cacheKey) === promise) this._probeCache.delete(cacheKey)
      })
    }
    return promise
  }

  _audioTracks (probe) {
    return (probe?.audios || []).map((track) => {
      const code = normalizeLanguage(track.language)
      return {
        ordinal: track.ordinal,
        codec: track.codec,
        language: code,
        label: `${code ? languageLabel(code) : track.language || 'Unknown'}${track.codec ? ` · ${track.codec}` : ''}`
      }
    })
  }

  _transcodeCachePath (entry, video = false, audioIndex = 0, sourceStat = null) {
    const hash = String(entry.infoHash || 'file').replace(/[^a-z0-9]/gi, '')
    const audioSuffix = audioIndex > 0 ? `-a${audioIndex}` : ''
    const signature = sourceStat
      ? `-${Math.max(0, Math.floor(Number(sourceStat.size) || 0))}-${Math.max(0, Math.floor(Number(sourceStat.mtimeMs) || 0))}`
      : ''
    return path.join(this.transcodesDir, `${hash}-${entry.fileIndex}${video ? '-video' : ''}${audioSuffix}${signature}.mp4`)
  }

  async _deleteTranscodeCaches (entry) {
    const hash = String(entry.infoHash || 'file').replace(/[^a-z0-9]/gi, '')
    const prefix = `${hash}-${entry.fileIndex}`
    let names = []
    try {
      names = await fs.readdir(this.transcodesDir)
    } catch {}
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      const rest = name.slice(prefix.length)
      if (!/^(?:-video)?(?:-a\d+)?(?:-\d+-\d+)?\.mp4(?:\.\d+\.\d+\.tmp)?$/.test(rest)) continue
      await fs.unlink(path.join(this.transcodesDir, name)).catch(() => {})
    }
  }

  _streamTranscodeArgs (input, video = false, start = 0, audioIndex = 0) {
    return [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      ...(start > 0 ? ['-ss', String(start)] : []),
      '-probesize', '5000000', '-analyzeduration', '5000000',
      '-i', input,
      '-map', '0:v:0?', '-map', `0:a:${audioIndex}?`,
      ...(video
        ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-crf', '23', '-pix_fmt', 'yuv420p',
            '-vf', "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            '-g', '24']
        : ['-c:v', 'copy']),
      '-c:a', 'aac', '-b:a', '256k', '-ac', '2',
      '-max_muxing_queue_size', '1024',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4', 'pipe:1'
    ]
  }

  /**
   * Pipe a file (or URL) through ffmpeg as fragmented MP4: video is copied,
   * unsupported audio is converted to AAC on the fly. When cacheTarget is set
   * the same stream is also saved there (via a temp file) so the next play can
   * use fast range requests.
   */
  _serveTranscodedStream (req, res, sourceInput, cacheTarget = null, video = false, start = 0, audioIndex = 0) {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    const ffmpeg = this._ffmpegPath
    const child = spawn(ffmpeg, this._streamTranscodeArgs(sourceInput, video, start, audioIndex), { stdio: ['ignore', 'pipe', 'pipe'] })

    this._activeMediaRequests += 1
    let counted = true
    const releaseRequest = () => {
      if (!counted) return
      counted = false
      this._activeMediaRequests = Math.max(0, this._activeMediaRequests - 1)
    }

    let started = false
    let stderr = ''
    let finished = false

    // Only one viewer fills the cache at a time.
    let cacheTemp = null
    let cacheStream = null
    if (cacheTarget && !this._transcodeJobs.has(cacheTarget) && !existsSync(cacheTarget)) {
      cacheTemp = `${cacheTarget}.${process.pid}.${Date.now()}.tmp`
      cacheStream = createWriteStream(cacheTemp)
      cacheStream.on('error', (error) => {
        this._logError('could not write audio cache', error)
        const temp = cacheTemp
        cacheStream = null
        cacheTemp = null
        this._transcodeJobs.delete(cacheTarget)
        if (temp) fs.unlink(temp).catch(() => {})
      })
      this._transcodeJobs.set(cacheTarget, true)
    }

    const discardCache = () => {
      if (!cacheTarget || !cacheStream) return
      const temp = cacheTemp
      const stream = cacheStream
      cacheStream = null
      this._transcodeJobs.delete(cacheTarget)
      try { stream.destroy() } catch {}
      if (temp) fs.unlink(temp).catch(() => {})
    }

    const finishCache = () => {
      if (!cacheTarget || !cacheStream) return
      const temp = cacheTemp
      const stream = cacheStream
      cacheStream = null
      stream.end(() => {
        fs.rename(temp, cacheTarget)
          .catch((error) => {
            this._logError('could not store audio cache', error)
            return fs.unlink(temp).catch(() => {})
          })
          .finally(() => {
            if (this._transcodeJobs.has(cacheTarget)) this._transcodeJobs.delete(cacheTarget)
          })
      })
    }

    const kill = () => {
      if (finished) return
      finished = true
      releaseRequest()
      try { child.kill('SIGKILL') } catch {}
      discardCache()
    }

    const fail = (error) => {
      this._logError('audio conversion failed', error instanceof Error ? error.message : error)
      kill()
      if (!res.headersSent) this._plainResponse(res, 500, 'Audio conversion failed.')
      else if (!res.writableEnded) res.destroy()
    }

    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-4000) })
    child.stdout.on('data', (chunk) => {
      if (!started) {
        started = true
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'none',
          'Cache-Control': 'no-store'
        })
      }
      if (cacheStream) cacheStream.write(chunk)
      if (!res.write(chunk)) {
        child.stdout.pause()
        res.once('drain', () => child.stdout.resume())
      }
    })
    child.on('error', fail)
    child.on('close', (code, signal) => {
      if (finished) return
      finished = true
      if (code !== 0 && !started) {
        discardCache()
        return fail(stderr.slice(-300) || `ffmpeg exited with code ${code}`)
      }
      if (code !== 0) {
        this._logError('audio conversion stopped early', code, signal, stderr.slice(-300))
        discardCache()
      } else {
        finishCache()
      }
      if (res.headersSent && !res.writableEnded) res.end()
      releaseRequest()
    })

    const abort = () => kill()
    res.on('close', abort)
    req.on('aborted', abort)
  }

  // ---------------------------------------------------------------- adding torrents

  async addMagnet (rawMagnet, options = {}) {
    const magnet = String(rawMagnet ?? '').trim()
    if (!magnet) throw new Error('Paste a magnet link first.')
    if (magnet.length > 20000) throw new Error('This magnet link is too long.')
    if (!/^magnet:\?/i.test(magnet)) {
      throw new Error('That is not a magnet link. It must start with "magnet:?".')
    }

    let parsed
    try {
      parsed = await parseTorrent(magnet)
    } catch {
      throw new Error('This magnet link is not valid. Check that you copied all of it.')
    }
    if (!parsed?.infoHash) {
      throw new Error('This magnet link has no BitTorrent info hash.')
    }

    return this._startSession(parsed, magnet, options?.entity)
  }

  async addTorrentFile (buffer, options = {}) {
    const bytes = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(buffer || [])
    if (bytes.length === 0) throw new Error('This .torrent file is empty.')
    if (bytes.length > 20 * 1024 * 1024) throw new Error('This .torrent file is too large.')

    let parsed
    try {
      parsed = await parseTorrent(bytes)
    } catch {
      throw new Error('This .torrent file is not valid.')
    }
    if (!parsed?.infoHash) throw new Error('This .torrent file has no info hash.')

    return this._startSession(parsed, bytes, options?.entity)
  }

  /**
   * Optional catalog metadata for a torrent, so downloaded files keep their
   * poster and can be grouped by movie/series in the Library.
   */
  _normalizeEntity (entity) {
    if (!entity || typeof entity !== 'object') return null
    const id = String(entity.id || '')
    if (!/^tt\d{5,}$/.test(id)) return null
    let poster = null
    if (typeof entity.poster === 'string') {
      try {
        const url = new URL(entity.poster)
        if (url.protocol === 'https:' && POSTER_HOSTS.has(url.hostname.toLowerCase())) {
          poster = url.toString().slice(0, 500)
        }
      } catch {}
    }
    return {
      id,
      type: entity.type === 'series' ? 'series' : 'movie',
      title: String(entity.title || '').slice(0, 200) || null,
      poster
    }
  }

  // Metadata (name, file list) normally arrives within seconds. If no peer
  // answers at all, stop pretending to load and surface an error the user can
  // act on instead of an endless spinner. Late metadata still recovers.
  _armMetadataTimeout (session) {
    if (!this.metadataTimeoutMs) return
    this._clearMetadataTimeout(session)
    session.metadataTimer = setTimeout(() => {
      session.metadataTimer = null
      if (session.removed || session.ready || this._destroyed) return
      session.status = 'error'
      session.error = 'No peers sent this torrent\'s details in time. Check the link, or try again later.'
      this._queueUpdate()
    }, this.metadataTimeoutMs)
  }

  _clearMetadataTimeout (session) {
    if (!session.metadataTimer) return
    clearTimeout(session.metadataTimer)
    session.metadataTimer = null
  }

  async _startSession (parsed, source, entity = null) {
    const infoHash = String(parsed.infoHash).toLowerCase()

    const existing = this.sessions.get(infoHash)
    if (existing) {
      return { infoHash, existing: true, name: existing.name }
    }

    const session = {
      infoHash,
      torrent: null,
      name: parsed.name || 'Finding torrent…',
      addedAt: new Date().toISOString(),
      status: 'loading',
      error: null,
      download: null,
      entity: this._normalizeEntity(entity),
      ready: false,
      fileListeners: false,
      resumeRecord: null,
      sidecarSubtitles: new Set(),
      finalizing: false,
      removed: false
    }
    this.sessions.set(infoHash, session)
    this._queueUpdate()

    try {
      // deselect: true means metadata is fetched, but no file data is downloaded
      // until the user streams a file or asks to save one.
      const torrent = this.client.add(source, { path: this.downloadDir, deselect: true }, () => {
        this._onTorrentReady(session)
      })
      session.torrent = torrent
      this._watchTrackerAnnounces(session, torrent)
      torrent.on('error', (error) => this._onTorrentError(session, error))
      torrent.on('warning', (error) => this._log('torrent warning', error?.message))
      this._armMetadataTimeout(session)
      return { infoHash, existing: false, name: session.name }
    } catch (error) {
      this.sessions.delete(infoHash)
      this._queueUpdate()
      throw new Error(cleanMessage(error, 'Could not add this torrent.'))
    }
  }

  async _resumeRecord (record) {
    const infoHash = String(record.infoHash).toLowerCase()
    if (this.sessions.has(infoHash)) return

    const torrentFile = path.join(this.torrentsDir, `${infoHash}.torrent`)
    const fileIndices = Array.isArray(record.fileIndices) ? [...record.fileIndices] : []
    const session = {
      infoHash,
      torrent: null,
      name: record.name || 'Resuming download…',
      addedAt: record.startedAt || new Date().toISOString(),
      status: 'loading',
      error: null,
      download: {
        fileIndices,
        status: record.status === 'paused' ? 'paused' : record.status === 'error' ? 'error' : 'queued',
        startedAt: record.startedAt || new Date().toISOString(),
        queuedAt: record.queuedAt || record.startedAt || new Date().toISOString(),
        filesMeta: Array.isArray(record.filesMeta) ? record.filesMeta : []
      },
      ready: false,
      fileListeners: false,
      resumeRecord: record,
      entity: this._normalizeEntity(record.entity),
      sidecarSubtitles: new Set(),
      finalizing: false,
      removed: false
    }
    this.sessions.set(infoHash, session)

    if (!existsSync(torrentFile)) {
      session.status = 'error'
      session.error = 'The torrent data for this download is missing. Remove it and add the torrent again.'
      session.download.status = 'error'
      this._updateDownloadRecord(session)
      await this._saveState()
      this._queueUpdate()
      return
    }

    try {
      const torrent = this.client.add(torrentFile, { path: this.downloadDir, deselect: true }, () => {
        this._onTorrentReady(session)
      })
      session.torrent = torrent
      this._watchTrackerAnnounces(session, torrent)
      torrent.on('error', (error) => this._onTorrentError(session, error))
      torrent.on('warning', (error) => this._log('torrent warning', error?.message))
      this._armMetadataTimeout(session)
    } catch (error) {
      session.status = 'error'
      session.error = cleanMessage(error, 'Could not resume this download.')
      session.download.status = 'error'
      this._updateDownloadRecord(session)
      await this._saveState()
      this._queueUpdate()
    }
  }

  async _persistTorrentFile (session) {
    const target = path.join(this.torrentsDir, `${session.infoHash}.torrent`)
    if (existsSync(target)) return
    const data = session.torrent?.torrentFile
    if (!data) return
    await fs.writeFile(target, Buffer.from(data))
  }

  _watchTrackerAnnounces (session, torrent) {
    session.discoveryStartedAt = Date.now()
    torrent.on('trackerAnnounce', () => {
      session.lastTrackerAnnounce = Date.now()
    })
  }

  _peerRetryAt (session) {
    return Math.max(
      (session.discoveryStartedAt || 0) + PEER_RETRY_DELAY_MS,
      session.lastRetryAt ? session.lastRetryAt + TRACKER_RETRY_DELAY_MS : 0,
      session.lastTrackerAnnounce ? session.lastTrackerAnnounce + TRACKER_RETRY_DELAY_MS : 0
    )
  }

  async retryPeers (infoHash) {
    const session = this.sessions.get(String(infoHash))
    const torrent = session?.torrent
    if (!torrent || torrent.destroyed || session.removed) throw new Error('This torrent is unavailable.')
    if (torrent.numPeers > 0) return { requested: false, reason: 'connected' }
    const tracker = torrent.discovery?.tracker
    if (!tracker || typeof tracker.update !== 'function') {
      throw new Error('Tracker discovery is not ready yet.')
    }
    // Give existing announcements time to complete and avoid repeatedly
    // requesting peers from trackers that have already responded.
    const next = this._peerRetryAt(session)
    if (Date.now() < next) {
      throw new Error(`Trackers were recently contacted. Try again in ${Math.ceil((next - Date.now()) / 60000)} min.`)
    }
    tracker.update()
    session.lastRetryAt = Date.now()
    return { requested: true }
  }

  _onTorrentReady (session) {
    if (session.removed || this._destroyed) return
    const torrent = session.torrent
    if (!torrent || torrent.destroyed) return

    this._clearMetadataTimeout(session)
    session.ready = true
    session.name = torrent.name || session.name
    session.error = null

    this._persistTorrentFile(session).catch((error) => this._logError('could not save torrent file', error))

    if (!session.fileListeners) {
      session.fileListeners = true
      torrent.files.forEach((file, index) => {
        file.on('done', () => this._onFileDone(session, index))
      })
    }

    if (session.resumeRecord) {
      const record = session.resumeRecord
      session.resumeRecord = null
      this._applyStoredSelection(session, record)
    } else if (!session.download) {
      session.status = 'ready'
    } else {
      session.status = session.download.status
    }

    this._queueUpdate()

    if (session.download) {
      setImmediate(() => this._checkDownloadComplete(session))
    }
    this._pumpDownloads()
  }

  _onTorrentError (session, error) {
    if (session.removed || this._destroyed) return
    this._clearMetadataTimeout(session)
    const message = cleanMessage(error, 'The torrent stopped with an error.')
    this._logError(`torrent error (${session.infoHash})`, message)

    session.error = message
    session.status = 'error'
    session.ready = false

    if (session.download) {
      session.download.status = 'error'
      const record = this.state.downloads.find((item) => item.infoHash === session.infoHash)
      if (record) {
        record.status = 'error'
        this._saveState()
      }
    }

    this._queueUpdate()
    this._pumpDownloads()
    this.emit('notice', { kind: 'error', message: `Torrent error: ${message}` })
  }

  _onClientError (error) {
    if (this._destroyed) return
    const message = cleanMessage(error, 'The torrent engine stopped with an error.')
    this._logError('client error', message)
    for (const session of this.sessions.values()) {
      if (session.removed) continue
      session.error = message
      session.status = 'error'
      session.ready = false
      if (session.download) session.download.status = 'error'
    }
    for (const record of this.state.downloads) record.status = 'error'
    this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    this.emit('notice', { kind: 'error', message: `Torrent engine error: ${message}` })
  }

  _onFileDone (session, index) {
    if (session.removed) return
    if (session.download?.fileIndices.includes(index)) {
      this._checkDownloadComplete(session)
    }
  }

  // ---------------------------------------------------------------- downloads

  async downloadFiles (infoHash, rawIndices) {
    const session = this._requireReadySession(infoHash)
    const torrent = session.torrent

    const requested = [...new Set((Array.isArray(rawIndices) ? rawIndices : [rawIndices]).map(Number))]
      .filter((index) => Number.isInteger(index) && index >= 0 && index < torrent.files.length)
      .sort((a, b) => a - b)

    if (requested.length === 0) throw new Error('Choose at least one file to download.')
    if (session.finalizing) throw new Error('This download is finishing. Try again in a moment.')

    const savedIds = new Set(
      this.state.library.filter((entry) => entry.infoHash === session.infoHash).map((entry) => entry.fileIndex)
    )
    const indices = requested.filter((index) => !savedIds.has(index))
    if (indices.length === 0) throw new Error('This file is already in your Library.')

    if (!session.download) {
      const now = new Date().toISOString()
      session.download = {
        fileIndices: [],
        status: 'queued',
        startedAt: now,
        queuedAt: now,
        filesMeta: []
      }
    }

    const download = session.download
    const added = []
    for (const index of indices) {
      if (!download.fileIndices.includes(index)) {
        download.fileIndices.push(index)
        added.push(index)
      }
    }
    download.fileIndices.sort((a, b) => a - b)

    if (added.length > 0) session.finalizing = false

    if (download.status === 'paused') {
      session.status = 'paused'
    } else if (download.status === 'downloading') {
      for (const index of added) {
        try {
          torrent.files[index].select()
        } catch (error) {
          this._logError('could not select file', error)
        }
      }
      session.status = 'downloading'
      if (torrent.paused) {
        try {
          torrent.resume()
        } catch {}
      }
    } else {
      // Queued or errored: (re)join the queue. _pumpDownloads starts it when
      // a slot is free.
      download.status = 'queued'
      download.queuedAt = download.queuedAt || new Date().toISOString()
      session.error = null
      session.status = session.ready ? 'queued' : 'loading'
    }

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    setImmediate(() => this._checkDownloadComplete(session))

    return {
      infoHash: session.infoHash,
      fileIndices: [...download.fileIndices],
      status: download.status
    }
  }

  // ------------------------------------------------------------ download queue

  setMaxActiveDownloads (value) {
    const next = Math.max(1, Math.floor(Number(value)) || 2)
    if (next === this.maxActiveDownloads) return this.maxActiveDownloads
    this.maxActiveDownloads = next
    this._pumpDownloads()
    return this.maxActiveDownloads
  }

  _activeDownloadCount () {
    let count = 0
    for (const session of this.sessions.values()) {
      if (session.download?.status === 'downloading') count += 1
    }
    return count
  }

  _queuedSessions () {
    return [...this.sessions.values()]
      .filter((session) => session.download?.status === 'queued')
      .sort((a, b) => String(a.download.queuedAt || '').localeCompare(String(b.download.queuedAt || '')))
  }

  /**
   * Start queued downloads while fewer than maxActiveDownloads are running.
   * FIFO by queuedAt, but a not-yet-ready head only blocks the queue for a
   * short grace period; after that, ready downloads behind it can start.
   */
  _pumpDownloads () {
    if (this._destroyed) return
    let free = this.maxActiveDownloads - this._activeDownloadCount()
    if (free <= 0) return

    for (const session of this._queuedSessions()) {
      if (free <= 0) break
      if (session.removed || session.finalizing) continue
      const torrent = session.torrent
      if (!torrent || torrent.destroyed) continue
      if (!session.ready) {
        const queuedAt = Date.parse(session.download?.queuedAt || '')
        if (!Number.isFinite(queuedAt) || Date.now() - queuedAt < QUEUE_READY_GRACE_MS) break
        continue
      }
      this._activateDownload(session)
      free -= 1
    }
  }

  _activateDownload (session) {
    const download = session.download
    const torrent = session.torrent
    if (!download || !torrent || torrent.destroyed) return

    download.status = 'downloading'
    session.status = 'downloading'
    for (const index of download.fileIndices) {
      try {
        torrent.files[index]?.select()
      } catch (error) {
        this._logError('could not select file', error)
      }
    }
    if (torrent.paused) {
      try {
        torrent.resume()
      } catch {}
    }

    this._updateDownloadRecord(session)
    this._saveState()
    this._queueUpdate()
    setImmediate(() => this._checkDownloadComplete(session))
  }

  async retryDownload (infoHash) {
    const session = this.sessions.get(String(infoHash))
    if (!session?.download) throw new Error('This download is not active.')
    if (session.download.status !== 'error') return { status: session.download.status }

    session.error = null
    session.download.status = 'queued'
    session.download.queuedAt = new Date().toISOString()
    session.status = session.ready ? 'queued' : 'loading'
    if (!session.ready && session.torrent && !session.torrent.destroyed) {
      this._armMetadataTimeout(session)
    }

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    return { status: session.download.status }
  }

  _applyStoredSelection (session, record) {
    const torrent = session.torrent
    const indices = [...new Set(
      (Array.isArray(record.fileIndices) ? record.fileIndices : [])
        .map(Number)
        .filter((index) => Number.isInteger(index) && index >= 0 && index < torrent.files.length)
    )].sort((a, b) => a - b)

    if (indices.length === 0) {
      session.download = {
        fileIndices: [],
        status: 'error',
        startedAt: record.startedAt || new Date().toISOString(),
        filesMeta: []
      }
      session.status = 'error'
      session.error = 'The torrent does not contain the files from this download.'
      this._updateDownloadRecord(session)
      this._saveState()
      this._queueUpdate()
      return
    }

    const status = record.status === 'paused'
      ? 'paused'
      : record.status === 'error'
        ? 'error'
        : 'queued'
    session.download = {
      fileIndices: indices,
      status,
      startedAt: record.startedAt || new Date().toISOString(),
      queuedAt: record.queuedAt || record.startedAt || new Date().toISOString(),
      filesMeta: Array.isArray(record.filesMeta) ? record.filesMeta : []
    }

    if (status === 'paused') {
      // Keep peer discovery alive while paused. A paused WebTorrent torrent
      // discards newly found peers, which would leave Resume with no swarm.
      session.status = 'paused'
    } else if (status === 'error') {
      session.status = 'error'
    } else {
      // The queue decides which downloads run; _pumpDownloads selects files.
      session.status = 'queued'
    }

    this._updateDownloadRecord(session)
    this._saveState()
    this._pumpDownloads()
  }

  _checkDownloadComplete (session) {
    if (session.removed || session.finalizing || this._destroyed) return
    const download = session.download
    const torrent = session.torrent
    if (!download || !session.ready || !torrent || torrent.destroyed) return

    const files = download.fileIndices.map((index) => torrent.files[index]).filter(Boolean)
    if (files.length === 0) return
    if (!files.every((file) => file.done)) return

    session.finalizing = true
    this._finalizeDownload(session).catch((error) => {
      session.finalizing = false
      this._logError('could not finish download', error)
      session.error = cleanMessage(error, 'Could not save the downloaded file.')
      session.status = 'error'
      if (session.download) session.download.status = 'error'
      const record = this.state.downloads.find((item) => item.infoHash === session.infoHash)
      if (record) record.status = 'error'
      this._saveState()
      this._queueUpdate()
      this.emit('notice', { kind: 'error', message: session.error })
    })
  }

  async _finalizeDownload (session) {
    const torrent = session.torrent
    const download = session.download
    const now = new Date().toISOString()
    const addedEntries = []
    const posterPath = session.entity ? await this._cacheEntityPoster(session.entity) : null

    for (const index of download.fileIndices) {
      const file = torrent.files[index]
      if (!file) continue

      const absolutePath = this._absForRelative(file.path)
      if (!absolutePath) {
        this._logError('refusing unsafe torrent path', file.path)
        continue
      }
      if (!existsSync(absolutePath)) {
        this._logError('completed file is missing on disk', absolutePath)
        continue
      }

      const episode = parseEpisodeName(file.name) ||
        (session.entity?.type === 'series' ? episodeFromHint(file.name) : null)
      const finalPath = session.entity
        ? await this._renameEpisodeFile(absolutePath, session.entity, episode)
        : absolutePath
      if (finalPath !== absolutePath) await this._renameSidecarFiles(session, absolutePath, finalPath)
      const finalName = path.basename(finalPath)
      const relativePath = path.relative(this.downloadDir, finalPath)

      const streamKey = `${session.infoHash}:${index}`
      const savedPlayback = this.state.streamProgress[streamKey] || null
      const existing = this.state.library.find((item) => item.id === `${session.infoHash}:${index}`) || null
      const entry = {
        id: `${session.infoHash}:${index}`,
        infoHash: session.infoHash,
        fileIndex: index,
        title: displayTitle(finalName),
        fileName: finalName,
        relativePath,
        size: file.length,
        mediaType: isVideoFile(finalName) ? 'video' : isAudioFile(finalName) ? 'audio' : 'other',
        entityId: session.entity?.id || null,
        entityType: session.entity?.type || null,
        entityTitle: session.entity?.title || null,
        posterUrl: session.entity?.poster || null,
        posterPath,
        season: episode?.season ?? null,
        episode: episode?.episode ?? null,
        progress: savedPlayback?.position ?? existing?.progress ?? null,
        duration: savedPlayback?.duration ?? existing?.duration ?? null,
        lastPlayedAt: savedPlayback?.updatedAt ?? existing?.lastPlayedAt ?? null,
        addedAt: now
      }

      const existingIndex = this.state.library.findIndex((item) => item.id === entry.id)
      if (existingIndex >= 0) this.state.library[existingIndex] = entry
      else this.state.library.push(entry)
      delete this.state.streamProgress[streamKey]

      addedEntries.push(entry)
    }

    if (addedEntries.length === 0) {
      throw new Error('The downloaded files could not be found on disk.')
    }

    this.state.downloads = this.state.downloads.filter((item) => item.infoHash !== session.infoHash)

    session.removed = true
    this.sessions.delete(session.infoHash)
    this._clearMetadataTimeout(session)
    await this._saveState()

    if (torrent && !torrent.destroyed && this.client) {
      try {
        await this.client.remove(torrent, { destroyStore: false })
      } catch (error) {
        this._logError('could not stop completed torrent', error)
      }
    }

    this._queueUpdate()

    const message = addedEntries.length === 1
      ? `"${addedEntries[0].title}" is saved in your Library.`
      : `${addedEntries.length} files are saved in your Library.`
    this.emit('notice', { kind: 'success', message })
    this._pumpDownloads()
  }

  async _uniqueFilePath (desiredPath) {
    if (!existsSync(desiredPath)) return desiredPath
    const directory = path.dirname(desiredPath)
    const extension = path.extname(desiredPath)
    const base = path.basename(desiredPath, extension)
    for (let index = 2; index < 100; index += 1) {
      const candidate = path.join(directory, `${base} (${index})${extension}`)
      if (!existsSync(candidate)) return candidate
    }
    throw new Error('Could not find a free file name for the download.')
  }

  /**
   * Rename downloaded episodes to "Series SxxEyy.ext" so packs with names like
   * "S2E4.mkv" stay readable and sortable.
   */
  async _renameEpisodeFile (absolutePath, entity, episode) {
    if (entity?.type !== 'series' || !entity.title || !episode) return absolutePath
    const desired = path.join(
      path.dirname(absolutePath),
      episodeFileName(entity.title, episode.season, episode.episode, path.extname(absolutePath))
    )
    if (desired === absolutePath) return absolutePath
    try {
      const target = await this._uniqueFilePath(desired)
      await fs.rename(absolutePath, target)
      return target
    } catch (error) {
      this._logError('could not rename episode', error)
      return absolutePath
    }
  }

  /** Keep subtitles saved next to a torrent video aligned with its new name. */
  async _renameSidecarFiles (session, oldVideoPath, newVideoPath) {
    if (!session.sidecarSubtitles?.size) return
    const oldBase = String(oldVideoPath).replace(/\.[^.]+$/, '')
    const newBase = String(newVideoPath).replace(/\.[^.]+$/, '')
    for (const sidecarPath of [...session.sidecarSubtitles]) {
      if (!sidecarPath.startsWith(oldBase)) continue
      const desired = `${newBase}${sidecarPath.slice(oldBase.length)}`
      if (desired === sidecarPath) continue
      try {
        const target = await this._uniqueFilePath(desired)
        await fs.rename(sidecarPath, target)
        session.sidecarSubtitles.delete(sidecarPath)
        session.sidecarSubtitles.add(target)
      } catch (error) {
        this._logError('could not rename subtitle', error)
      }
    }
  }

  /**
   * Save the movie/series poster once in the downloads folder and reuse it for
   * every episode, so the Library works offline.
   */
  async _cacheEntityPoster (entity) {
    if (!entity?.id || !entity.poster || !this._fetch) return null
    const directory = path.join(this.downloadDir, '.streami', 'posters')
    const existing = (await fs.readdir(directory).catch(() => []))
      .find((name) => name.startsWith(`${entity.id}.`))
    if (existing) return path.join('.streami', 'posters', existing)

    try {
      const response = await this._fetch(entity.poster, { headers: { accept: 'image/*' } })
      if (!response.ok) return null
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) return null

      const type = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
      if (!type.startsWith('image/') || type === 'image/svg+xml') return null
      const extension = type === 'image/webp'
        ? '.webp'
        : type === 'image/png'
          ? '.png'
          : type === 'image/gif'
            ? '.gif'
            : '.jpg'
      await fs.mkdir(directory, { recursive: true })
      const fileName = `${entity.id}${extension}`
      await fs.writeFile(path.join(directory, fileName), buffer)
      return path.join('.streami', 'posters', fileName)
    } catch (error) {
      this._logError('could not save poster', error)
      return null
    }
  }

  async pauseDownload (infoHash) {
    const session = this._requireReadySession(infoHash)
    const download = session.download
    if (!download) throw new Error('This torrent is not downloading.')
    if (download.status === 'paused') return { status: 'paused' }
    if (session.finalizing) throw new Error('This download is finishing. Try again in a moment.')

    download.status = 'paused'
    session.status = 'paused'

    // Drop the file selections so no more piece requests are made. We do not
    // call torrent.pause(): it makes WebTorrent ignore newly discovered peers,
    // which can leave a resumed download with nobody to download from.
    // Selections are restored when the user resumes.
    for (const index of download.fileIndices) {
      try {
        session.torrent.files[index]?.deselect()
      } catch (error) {
        this._logError('could not pause file', error)
      }
    }

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    return { status: 'paused' }
  }

  async resumeDownload (infoHash) {
    const session = this._requireReadySession(infoHash)
    const download = session.download
    if (!download) throw new Error('This torrent is not downloading.')
    if (download.status !== 'paused') return { status: download.status }
    if (session.finalizing) throw new Error('This download is finishing. Try again in a moment.')

    // Resume puts the item back in the queue; _pumpDownloads starts it when a
    // slot is free.
    download.status = 'queued'
    download.queuedAt = new Date().toISOString()
    session.status = 'queued'

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    return { status: download.status }
  }

  async moveDownloadInQueue (infoHash, direction) {
    const session = this.sessions.get(String(infoHash))
    if (!session?.download) throw new Error('This download is not active.')
    if (session.download.status !== 'queued') {
      return { moved: false, status: session.download.status, queuePosition: null }
    }
    const offset = direction === 'up' ? -1 : direction === 'down' ? 1 : 0
    if (!offset) throw new Error('Choose a queue direction.')

    const queued = this._queuedSessions()
    const index = queued.findIndex((item) => item.infoHash === session.infoHash)
    if (index < 0) return { moved: false, status: session.download.status, queuePosition: null }
    const nextIndex = Math.min(queued.length - 1, Math.max(0, index + offset))
    if (nextIndex === index) {
      return { moved: false, status: session.download.status, queuePosition: index + 1 }
    }

    const [item] = queued.splice(index, 1)
    queued.splice(nextIndex, 0, item)
    const base = Date.now() - (queued.length + 1) * 1000
    queued.forEach((queuedSession, position) => {
      queuedSession.download.queuedAt = new Date(base + position * 1000).toISOString()
      this._updateDownloadRecord(queuedSession)
    })

    await this._saveState()
    this._queueUpdate()
    this._pumpDownloads()
    const queuePosition = session.download.status === 'queued'
      ? this._queuedSessions().findIndex((entry) => entry.infoHash === session.infoHash) + 1
      : null
    return { moved: true, status: session.download.status, queuePosition }
  }

  async removeTorrent (infoHash) {
    const hash = String(infoHash)
    const session = this.sessions.get(hash)
    if (!session) return { removed: false }
    if (session.finalizing) throw new Error('This download is finishing. Try again in a moment.')

    const torrent = session.torrent
    const hadDownload = Boolean(session.download)
    const hasLibrary = this.state.library.some((entry) => entry.infoHash === hash)
    const canDestroyStore = !hasLibrary

    session.removed = true
    this.sessions.delete(hash)
    this._clearMetadataTimeout(session)

    let stateChanged = false
    if (hadDownload) {
      this.state.downloads = this.state.downloads.filter((item) => item.infoHash !== hash)
      stateChanged = true
    }
    if (canDestroyStore) {
      for (const key of Object.keys(this.state.streamProgress)) {
        if (key.startsWith(`${hash}:`)) {
          delete this.state.streamProgress[key]
          stateChanged = true
        }
      }
    }
    if (stateChanged) await this._saveState()

    if (torrent && !torrent.destroyed && this.client) {
      // When a Library entry shares this infoHash the completed files must stay,
      // so the store is kept. Any partial pieces of other files in the same
      // torrent are left on disk on purpose: files in a multi-file torrent share
      // pieces, so deleting them individually could corrupt the saved files.
      try {
        await this.client.remove(torrent, { destroyStore: canDestroyStore })
      } catch (error) {
        this._logError('could not remove torrent', error)
      }
    } else if (canDestroyStore) {
      await this._deletePartialFiles(session)
    }

    if (canDestroyStore) {
      for (const sidecarPath of session.sidecarSubtitles || []) {
        const safePath = this._absForRelative(path.relative(this.downloadDir, sidecarPath))
        if (safePath) await fs.unlink(safePath).catch(() => {})
      }
    }

    this._queueUpdate()
    this._pumpDownloads()
    return { removed: true, deletedFiles: canDestroyStore }
  }

  async _deletePartialFiles (session) {
    const candidates = []
    if (session.torrent?.files?.length) {
      for (const file of session.torrent.files) candidates.push(file.path)
    }
    for (const meta of session.download?.filesMeta || []) {
      if (meta?.relativePath) candidates.push(meta.relativePath)
    }

    for (const relativePath of new Set(candidates)) {
      const absolutePath = this._absForRelative(relativePath)
      if (!absolutePath) continue
      try {
        await fs.unlink(absolutePath)
      } catch {}
    }
  }

  // ---------------------------------------------------------------- streaming

  _requireReadySession (infoHash) {
    const session = this.sessions.get(String(infoHash))
    if (!session || session.removed) throw new Error('This torrent is no longer active.')
    if (session.status === 'error' || !session.torrent || session.torrent.destroyed) {
      throw new Error(session.error || 'This torrent is not available.')
    }
    if (!session.ready || !session.torrent.ready) {
      throw new Error('This torrent is still loading. Try again in a moment.')
    }
    return session
  }

  async streamFile (infoHash, fileIndex, options = {}) {
    const session = this._requireReadySession(infoHash)

    if (session.download?.status === 'paused') {
      throw new Error('Resume the download before you stream this file.')
    }

    const index = Number(fileIndex)
    const file = Number.isInteger(index) ? session.torrent.files[index] : null
    if (!file) throw new Error('This file is not in the torrent.')
    if (!isMediaFile(file.name)) throw new Error('This file is not a video or audio file.')

    const requestedAudio = parseAudioIndex(options?.audioIndex)
    const originalUrl = `${this._mediaBase}/torrent/${session.infoHash}/${index}`
    // A named HEVC release already needs video conversion. Avoid opening a
    // blocking probe before starting it, but discover its duration in the
    // background so the player can show remaining time and seek.
    const namedVideoTranscode = needsVideoTranscode(null, file.name)
    const probeKey = `torrent:${session.infoHash}:${index}`
    let probe
    if (namedVideoTranscode) {
      probe = this._probeStore.get(probeKey) || null
      if (!probe) this._probeMedia(originalUrl, probeKey, 20000).catch((error) => this._logError('video probe failed', error))
    } else {
      probe = await this._probeMedia(originalUrl, probeKey)
    }
    const videoTranscode = needsVideoTranscode(probe, file.name)
    if (videoTranscode && !this._ffmpegPath) throw new Error('This video needs ffmpeg to play in Streami.')
    const audios = this._audioTracks(probe)
    const audioIndex = requestedAudio > 0 && requestedAudio < audios.length ? requestedAudio : 0
    const forceAudioTranscode = audioIndex > 0
    if (forceAudioTranscode && !this._ffmpegPath) throw new Error('This audio track needs ffmpeg to play in Streami.')
    const transcode = Boolean((needsAudioConversion(probe, file.name) || videoTranscode || forceAudioTranscode) && this._ffmpegPath)

    const params = new URLSearchParams()
    if (videoTranscode) params.set('video', '1')
    if (transcode && audioIndex > 0) params.set('audio', String(audioIndex))

    return {
      infoHash: session.infoHash,
      fileIndex: index,
      url: transcode
        ? `${this._mediaBase}/transcode/torrent/${session.infoHash}/${index}${params.size ? `?${params}` : ''}`
        : originalUrl,
      title: displayTitle(file.name),
      fileName: file.name,
      size: file.length,
      type: file.type,
      canPlay: isStreamableVideo(file.name),
      transcode,
      videoTranscode,
      videoCodec: probe?.videoCodec || null,
      audioCodec: probe?.audioCodec || null,
      audioIndex,
      audios,
      duration: probe?.duration || null,
      playback: this._playbackForTorrent(session.infoHash, index)
    }
  }

  // ---------------------------------------------------------------- library

  async addLocalVideo (filePath) {
    const raw = typeof filePath === 'string' ? filePath : ''
    if (!raw || !path.isAbsolute(raw)) throw new Error('Choose a video file from this computer.')
    const rawName = path.basename(raw)
    if (!isVideoFile(rawName)) throw new Error('That file is not a supported video.')
    let absolutePath
    try {
      absolutePath = await fs.realpath(raw)
    } catch {
      absolutePath = path.resolve(raw)
    }
    let stat
    try {
      stat = await fs.stat(absolutePath)
    } catch {
      throw new Error('That video file could not be found.')
    }
    if (!stat.isFile()) throw new Error('That is not a video file.')
    let fileName = path.basename(absolutePath)
    if (!isVideoFile(fileName)) {
      absolutePath = path.resolve(raw)
      fileName = rawName
    }
    const hash = crypto.createHash('sha1').update(absolutePath).digest('hex').slice(0, 16)
    const id = `local:${hash}`
    const existing = this.state.library.find((item) => item.id === id || (item.source === 'local' && item.localPath === absolutePath))
    if (existing) {
      existing.source = 'local'
      existing.localPath = absolutePath
      existing.fileName = fileName
      existing.title = displayTitle(fileName)
      existing.size = stat.size
      existing.mediaType = 'video'
      await this._saveState()
      this._queueUpdate()
      return { id: existing.id, title: existing.title, existing: true }
    }
    const entry = {
      id,
      infoHash: `local${hash}`,
      fileIndex: 0,
      source: 'local',
      localPath: absolutePath,
      title: displayTitle(fileName),
      fileName,
      relativePath: '',
      size: stat.size,
      mediaType: 'video',
      addedAt: new Date().toISOString(),
      progress: null,
      duration: null,
      lastPlayedAt: null
    }
    this.state.library.push(entry)
    await this._saveState()
    this._queueUpdate()
    return { id: entry.id, title: entry.title, existing: false }
  }

  getLibraryItemPath (id) {
    const entry = this.state.library.find((item) => item.id === String(id))
    if (!entry) throw new Error('This item is no longer in your Library.')
    const absolutePath = this._entryAbsolutePath(entry)
    if (!absolutePath) throw new Error('This file is unavailable.')
    if (!existsSync(absolutePath)) throw new Error('This file is no longer on disk.')
    return absolutePath
  }

  async getLibraryMediaInfo (id, options = {}) {
    const entry = this.state.library.find((item) => item.id === String(id))
    if (!entry) throw new Error('This item is no longer in your Library.')
    const absolutePath = this._entryAbsolutePath(entry)
    if (!absolutePath) throw new Error('This file is unavailable.')
    const stat = await fs.stat(absolutePath)
    const probe = await this._probeMedia(absolutePath, `local:${entry.id}:${stat.size}:${stat.mtimeMs}`)
    const audios = this._audioTracks(probe)
    const requestedAudio = parseAudioIndex(options?.audioIndex)
    const audioIndex = requestedAudio > 0 && requestedAudio < audios.length ? requestedAudio : 0
    const forceAudioTranscode = audioIndex > 0
    if (forceAudioTranscode && !this._ffmpegPath) throw new Error('This audio track needs ffmpeg to play in Streami.')
    const transcode = Boolean(this._ffmpegPath && (needsLocalTranscode(probe, entry.fileName) || forceAudioTranscode))
    return {
      duration: probe?.duration || entry.duration || null,
      transcode,
      audioIndex,
      audios,
      progress: Number.isFinite(entry.progress) && entry.progress > 0 ? entry.progress : 0
    }
  }

  async setPlaybackProgress (target, position, duration) {
    const pos = Number(position)
    if (!Number.isFinite(pos) || pos < 0) return { saved: false }
    const rawDuration = Number(duration)
    const safeDuration = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null
    const clamped = safeDuration ? Math.min(pos, safeDuration) : pos
    const endMargin = safeDuration ? Math.min(10, safeDuration * 0.05) : 0
    const clear = clamped < 5 || (safeDuration != null && clamped >= safeDuration - endMargin)
    const now = new Date().toISOString()

    if (target?.kind === 'library') {
      const entry = this.state.library.find((item) => item.id === String(target.id))
      if (!entry) return { saved: false }
      entry.progress = clear ? null : clamped
      entry.duration = safeDuration || entry.duration || null
      entry.lastPlayedAt = now
      await this._saveState()
      this._queueUpdate()
      return { saved: !clear, position: clear ? 0 : clamped, duration: entry.duration }
    }

    if (target?.kind === 'torrent') {
      const hash = String(target.infoHash || '')
      const index = Number(target.fileIndex)
      if (!hash || !Number.isInteger(index) || index < 0) return { saved: false }
      const libraryEntry = this.state.library.find((item) => item.infoHash === hash && item.fileIndex === index)
      if (libraryEntry) {
        return this.setPlaybackProgress({ kind: 'library', id: libraryEntry.id }, position, duration)
      }
      const session = this.sessions.get(hash)
      if (!session || session.removed) return { saved: false }
      const key = `${hash}:${index}`
      if (clear) {
        delete this.state.streamProgress[key]
      } else {
        this.state.streamProgress[key] = {
          position: clamped,
          duration: safeDuration || this.state.streamProgress[key]?.duration || null,
          updatedAt: now
        }
      }
      await this._saveState()
      this._queueUpdate()
      return { saved: !clear, position: clear ? 0 : clamped, duration: safeDuration }
    }

    return { saved: false }
  }

  _playbackForTorrent (infoHash, fileIndex, libraryPlayback = null) {
    const saved = this.state.streamProgress[`${infoHash}:${fileIndex}`]
    if (saved) return { position: saved.position, duration: saved.duration, updatedAt: saved.updatedAt }
    const entry = libraryPlayback
      ? libraryPlayback.get(fileIndex)
      : this.state.library.find((item) => item.infoHash === infoHash && item.fileIndex === fileIndex)
    if (entry && Number.isFinite(entry.progress) && entry.progress > 0) {
      return { position: entry.progress, duration: entry.duration || null, updatedAt: entry.lastPlayedAt || null }
    }
    return null
  }

  async deleteLibraryItem (id) {
    const entry = this.state.library.find((item) => item.id === String(id))
    if (!entry) throw new Error('This item is no longer in your Library.')

    const isLocal = entry.source === 'local'
    const absolutePath = this._entryAbsolutePath(entry)
    if (!absolutePath) throw new Error('The file path is not safe to delete.')

    if (!isLocal) {
      try {
        await fs.unlink(absolutePath)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          throw new Error(`Could not delete the file: ${cleanMessage(error)}`)
        }
      }
    }

    this.state.library = this.state.library.filter((item) => item.id !== entry.id)
    delete this.state.streamProgress[`${entry.infoHash}:${entry.fileIndex}`]
    if (!isLocal) this._existsCache.delete(entry.relativePath)
    if (entry.posterPath) {
      const stillUsed = this.state.library.some((item) => item.posterPath === entry.posterPath)
      const posterAbsolute = this._absForRelative(entry.posterPath)
      if (!stillUsed && posterAbsolute) await fs.unlink(posterAbsolute).catch(() => {})
    }
    await this._deleteTranscodeCaches(entry)
    if (!isLocal) {
      await this._deleteSidecarSubtitles(absolutePath)
      const torrentStillUsed = this.state.library.some((item) => item.infoHash === entry.infoHash) ||
        this.state.downloads.some((item) => item.infoHash === entry.infoHash)
      if (!torrentStillUsed) {
        await fs.unlink(path.join(this.torrentsDir, `${entry.infoHash}.torrent`)).catch(() => {})
      }
    }
    const probePrefix = `local:${entry.id}:`
    let probeChanged = false
    for (const key of [...this._probeStore.keys()]) {
      if (key.startsWith(probePrefix)) {
        this._probeStore.delete(key)
        probeChanged = true
      }
    }
    for (const key of [...this._probeCache.keys()]) {
      if (key.startsWith(probePrefix)) this._probeCache.delete(key)
    }
    for (const key of [...this._subtitleCache.keys()]) {
      if (key.startsWith(`${absolutePath}:`)) this._subtitleCache.delete(key)
    }
    if (probeChanged) this._saveProbeCache()
    await this._saveState()
    this._queueUpdate()
    return { id: entry.id, title: entry.title, deletedFile: !isLocal }
  }

  async _deleteSidecarSubtitles (absolutePath) {
    const directory = path.dirname(absolutePath)
    const videoStem = stemOf(path.basename(absolutePath)).toLowerCase()
    let names = []
    try { names = await fs.readdir(directory) } catch { return }
    for (const name of names) {
      if (!isSubtitleFile(name)) continue
      const stem = stemOf(name).toLowerCase()
      if (stem !== videoStem && !stem.startsWith(`${videoStem}.`)) continue
      const suffix = stem.slice(videoStem.length + 1)
      if (stem !== videoStem && suffix !== 'sub' && !normalizeLanguage(suffix)) continue
      await fs.unlink(path.join(directory, name)).catch(() => {})
    }
  }

  // ---------------------------------------------------------------- subtitles

  /**
   * Subtitle sources for a playing item.
   * target: { kind: 'torrent', infoHash, fileIndex } | { kind: 'library', id }
   */
  async listSubtitles (target) {
    if (target?.kind === 'torrent') {
      const session = this._requireReadySession(target.infoHash)
      const index = Number(target.fileIndex)
      if (!Number.isInteger(index) || index < 0 || index >= session.torrent.files.length) {
        throw new Error('This file is not in the torrent.')
      }
      return this._listTorrentSubtitles(session.torrent, index)
    }

    if (target?.kind === 'library') {
      const entry = this.state.library.find((item) => item.id === String(target.id))
      if (!entry) throw new Error('This video is not in your Library.')
      const absolutePath = this._entryAbsolutePath(entry)
      if (!absolutePath) throw new Error('The file path is not valid.')
      return this._listLocalSubtitles(entry, absolutePath)
    }

    throw new Error('Unknown subtitle source.')
  }

  /**
   * Subtitle text as WebVTT for one id returned by listSubtitles (or an
   * embedded track index).
   */
  async loadSubtitle (target, subtitleId) {
    const id = String(subtitleId || '')

    if (id.startsWith('online:')) {
      const targetKey = this._targetKey(target)
      const results = targetKey ? this._onlineSubtitles.get(targetKey) : null
      const index = Number(id.slice('online:'.length))
      const result = Number.isInteger(index) ? results?.[index] : null
      if (!result) throw new Error('That subtitle is no longer available. Search again.')
      const buffer = await this._fetchSubtitleFile(result.url, 10 * 1024 * 1024)
      return {
        label: result.fileName || result.label,
        language: result.language,
        vtt: await this._toVtt(buffer, result.fileName || result.label)
      }
    }

    if (target?.kind === 'torrent') {
      const session = this._requireReadySession(target.infoHash)
      const match = /^file:(\d+)$/.exec(id)
      if (!match) throw new Error('That subtitle is not available.')
      const file = session.torrent.files[Number(match[1])]
      if (!file || !isSubtitleFile(file.name)) throw new Error('That subtitle is not available.')
      const buffer = await this._readTorrentFile(file, 10 * 1024 * 1024)
      return {
        label: file.name,
        language: languageFromName(file.name)?.code || null,
        vtt: await this._toVtt(buffer, file.name)
      }
    }

    if (target?.kind === 'library') {
      const entry = this.state.library.find((item) => item.id === String(target.id))
      if (!entry) throw new Error('This video is not in your Library.')
      const absolutePath = this._entryAbsolutePath(entry)
      if (!absolutePath) throw new Error('The file path is not valid.')

      const embedded = /^embedded:(\d+)$/.exec(id)
      if (embedded) {
        const vtt = await this._extractEmbeddedSubtitle(absolutePath, Number(embedded[1]))
        return { label: `Embedded ${Number(embedded[1]) + 1}`, language: null, vtt }
      }

      const sidecar = /^sidecar:(.+)$/.exec(id)
      if (sidecar) {
        const name = sidecar[1]
        if (path.basename(name) !== name || !isSubtitleFile(name)) throw new Error('That subtitle is not available.')
        const filePath = path.join(path.dirname(absolutePath), name)
        const stat = await fs.stat(filePath).catch(() => null)
        if (!stat?.isFile()) throw new Error('That subtitle file is missing.')
        if (stat.size > 10 * 1024 * 1024) throw new Error('That subtitle file is too large.')
        const buffer = await fs.readFile(filePath)
        return {
          label: name,
          language: languageFromName(name)?.code || null,
          vtt: await this._toVtt(buffer, name)
        }
      }
    }

    throw new Error('That subtitle is not available.')
  }

  /** Convert a subtitle file picked from disk into WebVTT. */
  async subtitleFromFile (filePath, buffer) {    const name = path.basename(String(filePath || 'subtitle'))
    if (!isSubtitleFile(name)) throw new Error('That is not a subtitle file.')
    if (!buffer || buffer.length === 0) throw new Error('That subtitle file is empty.')
    if (buffer.length > 10 * 1024 * 1024) throw new Error('That subtitle file is too large.')
    return {
      label: name,
      language: languageFromName(name)?.code || null,
      vtt: await this._toVtt(buffer, name)
    }
  }

  /**
   * Save a subtitle next to its video and make sure the video is downloading.
   * target is the same as for listSubtitles; the subtitle is written as a
   * WebVTT sidecar so the Library picks it up later.
   */
  async downloadWithSubtitle (target, { vtt, language = null } = {}) {
    const text = typeof vtt === 'string' ? vtt : ''
    if (!text) throw new Error('Choose a subtitle first.')

    if (target?.kind === 'torrent') {
      const session = this._requireReadySession(target.infoHash)
      const index = Number(target.fileIndex)
      const file = Number.isInteger(index) ? session.torrent.files[index] : null
      if (!file) throw new Error('This file is not in the torrent.')
      const absolutePath = this._absForRelative(file.path)
      if (!absolutePath) throw new Error('The file path is not safe.')

      // Start (or keep) the video download first so a failed start never
      // leaves an orphan subtitle file behind; "already saved/selected" is fine.
      try {
        await this.downloadFiles(target.infoHash, [index])
      } catch (error) {
        if (!/already/i.test(error.message)) throw error
      }
      const subtitlePath = await this._writeSubtitleNextTo(absolutePath, text, language)
      session.sidecarSubtitles.add(subtitlePath)
      return { subtitlePath, downloading: true }
    }

    if (target?.kind === 'library') {
      const entry = this.state.library.find((item) => item.id === String(target.id))
      if (!entry) throw new Error('This video is not in your Library.')
      const absolutePath = this._entryAbsolutePath(entry)
      if (!absolutePath) throw new Error('The file path is not safe.')
      const subtitlePath = await this._writeSubtitleNextTo(absolutePath, text, language)
      return { subtitlePath, downloading: false }
    }

    throw new Error('Unknown subtitle source.')
  }

  async _writeSubtitleNextTo (videoPath, text, language) {
    const base = String(videoPath).replace(/\.[^.]+$/, '')
    const suffix = language ? `.${String(language).replace(/[^a-z0-9-]/gi, '')}` : '.sub'
    const subtitlePath = `${base}${suffix}.vtt`
    await fs.mkdir(path.dirname(subtitlePath), { recursive: true })
    await fs.writeFile(subtitlePath, text, 'utf8')
    return subtitlePath
  }

  _listTorrentSubtitles (torrent, fileIndex) {
    const videoStem = stemOf(torrent.files[fileIndex]?.name).toLowerCase()
    const items = []

    torrent.files.forEach((file, index) => {
      if (!isSubtitleFile(file.name)) return
      const stem = stemOf(file.name).toLowerCase()
      const related = Boolean(videoStem && stem && (stem.includes(videoStem) || videoStem.includes(stem)))
      items.push({
        id: `file:${index}`,
        label: file.path,
        language: languageFromName(file.name)?.code || null,
        rank: related ? 0 : 1
      })
    })

    return items
      .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
      .slice(0, 30)
      .map(({ rank, ...item }) => item)
  }

  async _listLocalSubtitles (entry, absolutePath) {
    const items = []

    let stat = null
    try { stat = await fs.stat(absolutePath) } catch {}
    if (!stat) return items

    // Shares the probe cache key with playback, so opening the video and
    // listing its subtitles costs one ffmpeg run.
    const probe = await this._probeMedia(absolutePath, `local:${entry.id}:${stat.size}:${stat.mtimeMs}`)
    for (const subtitle of probe?.subtitles || []) {
      const code = normalizeLanguage(subtitle.language)
      const label = `Embedded ${subtitle.ordinal + 1}${code ? ` · ${languageLabel(code)}` : ''} (${subtitle.codec})`
      items.push({ id: `embedded:${subtitle.ordinal}`, label, language: code, rank: 0 })
    }

    const dir = path.dirname(absolutePath)
    const videoStem = stemOf(path.basename(absolutePath)).toLowerCase()
    let names = []
    try { names = await fs.readdir(dir) } catch {}
    for (const name of names) {
      if (!isSubtitleFile(name)) continue
      const related = stemOf(name).toLowerCase().startsWith(videoStem)
      items.push({
        id: `sidecar:${name}`,
        label: name,
        language: languageFromName(name)?.code || null,
        rank: related ? 0 : 2
      })
    }

    return items
      .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
      .slice(0, 30)
      .map(({ rank, ...item }) => item)
  }

  _readTorrentFile (file, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let length = 0
      let settled = false
      const stream = file.createReadStream()
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) {
          try { stream.destroy() } catch {}
          reject(error)
        } else {
          resolve(value)
        }
      }
      const timer = setTimeout(() => finish(new Error('The subtitle file took too long to download.')), 30000)
      stream.on('data', (chunk) => {
        length += chunk.length
        if (length > limit) return finish(new Error('The subtitle file is too large.'))
        chunks.push(chunk)
      })
      stream.on('end', () => finish(null, Buffer.concat(chunks)))
      stream.on('error', (error) => finish(new Error(cleanMessage(error, 'Could not read the subtitle file.'))))
    })
  }

  async _toVtt (buffer, name) {
    const text = decodeSubtitleText(buffer)
    const format = detectSubtitleFormat(name, text)
    if (format === 'vtt') {
      return /^\s*WEBVTT/.test(text) ? text : `WEBVTT\n\n${text}`
    }
    const demuxer = format === 'ass' ? 'ass' : 'srt'
    return this._runFfmpeg(
      ['-hide_banner', '-loglevel', 'error', '-f', demuxer, '-i', 'pipe:0', '-f', 'webvtt', 'pipe:1'],
      Buffer.from(text, 'utf8'),
      30 * 1024 * 1024,
      30000
    )
  }

  _runFfmpeg (args, input, limit, timeoutMs) {
    const ffmpeg = this._ffmpegPath
    if (!ffmpeg) return Promise.reject(new Error('ffmpeg is not available.'))

    return new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] })
      const chunks = []
      let length = 0
      let stderr = ''
      let settled = false

      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { child.kill('SIGKILL') } catch {}
        if (error) reject(error)
        else resolve(value)
      }

      const timer = setTimeout(() => finish(new Error('Subtitle conversion took too long.')), timeoutMs)
      child.stdout.on('data', (chunk) => {
        length += chunk.length
        if (length > limit) return finish(new Error('The subtitle output is too large.'))
        chunks.push(chunk)
      })
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000) })
      child.on('error', () => finish(new Error('ffmpeg is not available.')))
      child.on('close', (code) => {
        if (code !== 0) return finish(new Error(stderr.trim() || `ffmpeg exited with code ${code}.`))
        finish(null, Buffer.concat(chunks).toString('utf8'))
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
  }

  _extractEmbeddedSubtitle (absolutePath, ordinal) {
    return fs.stat(absolutePath).then((stat) => {
      const key = `${absolutePath}:${ordinal}:${stat.size}:${stat.mtimeMs}`
      const cached = this._subtitleCache.get(key)
      if (cached) return cached

      const promise = this._runFfmpeg(
        ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', absolutePath, '-map', `0:s:${ordinal}`, '-f', 'webvtt', 'pipe:1'],
        Buffer.alloc(0),
        30 * 1024 * 1024,
        120000
      ).catch((error) => {
        this._subtitleCache.delete(key)
        throw error
      })

      this._subtitleCache.set(key, promise)
      while (this._subtitleCache.size > 30) {
        this._subtitleCache.delete(this._subtitleCache.keys().next().value)
      }
      return promise
    })
  }

  // ------------------------------------------------------- online subtitles

  _targetKey (target) {
    if (target?.kind === 'torrent') return `torrent:${String(target.infoHash)}:${Number(target.fileIndex)}`
    if (target?.kind === 'library') return `library:${String(target.id)}`
    return null
  }

  async _fetchJson (url) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    try {
      const response = await this._fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json' }
      })
      if (!response.ok) throw new Error(`The subtitle service answered with HTTP ${response.status}.`)
      return await response.json()
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('The subtitle service took too long to answer.')
      throw new Error(cleanMessage(error, 'Could not reach the subtitle service.'))
    } finally {
      clearTimeout(timer)
    }
  }

  async _fetchSubtitleFile (url, limit) {
    if (!isAllowedSubtitleUrl(url)) throw new Error('That subtitle link is not valid.')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    try {
      const response = await this._fetch(url, {
        signal: controller.signal,
        headers: { accept: 'text/plain, application/x-subrip, */*' }
      })
      if (!response.ok) throw new Error(`The subtitle file answered with HTTP ${response.status}.`)
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length === 0) throw new Error('The subtitle file is empty.')
      if (buffer.length > limit) throw new Error('The subtitle file is too large.')
      return buffer
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('The subtitle download took too long.')
      throw new Error(cleanMessage(error, 'Could not download the subtitle.'))
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Map a release name to an IMDb id: strip quality/codec noise, search the
   * matching Cinemeta catalog, and keep the best name + year match. Episode
   * names ("S01E02") resolve to a series id with the episode appended.
   */
  async _resolveOnlineVideoId (hint) {
    const { title, year, episode } = titleCandidates(hint)
    if (!title || title.length < 2) return null

    const type = episode ? 'series' : 'movie'
    const payload = await this._fetchJson(`${CINEMETA_BASE}/catalog/${type}/top/search=${encodeURIComponent(title)}.json`)
    const metas = Array.isArray(payload?.metas) ? payload.metas : []
    const wanted = normalizeTitle(title)

    let best = null
    let bestScore = 0
    for (const meta of metas) {
      const id = String(meta?.imdb_id || meta?.id || '')
      if (!/^tt\d{5,}$/.test(id)) continue

      const name = normalizeTitle(meta?.name)
      let score = 0
      if (name === wanted) score += 60
      else if (name.includes(wanted) || wanted.includes(name)) score += 30
      else continue

      const metaYear = String(meta?.releaseInfo || meta?.year || '')
      if (year && metaYear.startsWith(year)) score += 40

      if (score > bestScore) {
        bestScore = score
        best = { id, name: String(meta?.name || title) }
      }
    }

    if (!best || bestScore < 30) return null
    return {
      kind: type,
      videoId: episode ? `${best.id}:${episode.season}:${episode.episode}` : best.id,
      title: best.name
    }
  }

  /**
   * Search online subtitles for the playing item and score them: preferred
   * language first, then release-name matches with the video.
   */
  async searchOnlineSubtitles (target, { hint = '', preferredLanguage = 'en', imdbId = null, imdbType = null } = {}) {
    const targetKey = this._targetKey(target)
    if (!targetKey) throw new Error('Unknown subtitle source.')
    if (!this._fetch) return { tracks: [], defaultId: null, resolvedTitle: null }

    // When the torrent's catalog metadata is known, use its IMDb id instead of
    // guessing from the release name (anime names are often romaji).
    const preferredId = /^tt\d{5,}$/.test(String(imdbId || '')) ? String(imdbId) : null
    let resolved = null
    if (preferredId) {
      if (imdbType !== 'series') {
        resolved = { kind: 'movie', videoId: preferredId, title: '' }
      } else {
        const episode = episodeFromHint(hint)
        if (episode) resolved = { kind: 'series', videoId: `${preferredId}:${episode.season}:${episode.episode}`, title: '' }
      }
    }
    if (!resolved) resolved = await this._resolveOnlineVideoId(hint)
    if (!resolved) {
      this._onlineSubtitles.delete(targetKey)
      return { tracks: [], defaultId: null, resolvedTitle: null }
    }

    const payload = await this._fetchJson(`${OPENSUBTITLES_BASE}/subtitles/${resolved.kind}/${resolved.videoId}.json`)
    const entries = Array.isArray(payload?.subtitles) ? payload.subtitles : []
    const preferred = normalizeLanguage(preferredLanguage) || 'en'
    const hintTokens = tokenizeRelease(hint)
    const results = []

    for (const entry of entries) {
      if (!entry || typeof entry.url !== 'string' || !isAllowedSubtitleUrl(entry.url)) continue

      const language = normalizeLanguage(entry.lang)
      let score = language === preferred ? 100 : language === 'en' ? 40 : 0
      const subTokens = tokenizeRelease([entry.movieReleaseName, entry.subtitleFileName, entry.releaseGroup, entry.releaseFormat].filter(Boolean).join(' '))
      let matches = 0
      for (const token of subTokens) if (hintTokens.has(token)) matches += 1
      score += Math.min(matches, 10) * 5
      if (/utf-?8/i.test(String(entry.SubEncoding || ''))) score += 2

      results.push({
        url: entry.url,
        fileName: String(entry.subtitleFileName || ''),
        language,
        label: `${language ? languageLabel(language) : String(entry.lang || 'Unknown').toUpperCase()}${entry.releaseGroup ? ` · ${entry.releaseGroup}` : ''}${entry.subtitleFileName ? ` · ${entry.subtitleFileName}` : ''}`,
        score
      })
    }

    results.sort((a, b) => b.score - a.score)
    results.forEach((item, index) => { item.id = `online:${index}` })
    this._onlineSubtitles.set(targetKey, results)
    while (this._onlineSubtitles.size > 50) {
      this._onlineSubtitles.delete(this._onlineSubtitles.keys().next().value)
    }

    const tracks = results.slice(0, 40).map(({ id, label, language }) => ({ id, label, language }))
    return { tracks, defaultId: tracks[0]?.id || null, resolvedTitle: resolved.title }
  }

  // ------------------------------------------------------------------- cache

  async _directoryStats (directory) {
    let files = 0
    let bytes = 0
    let entries = []
    try {
      entries = await fs.readdir(directory, { withFileTypes: true })
    } catch {
      return { files, bytes }
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      try {
        const stat = await fs.stat(path.join(directory, entry.name))
        files += 1
        bytes += stat.size
      } catch {}
    }
    return { files, bytes }
  }

  async getCacheInfo () {
    const transcode = await this._directoryStats(this.transcodesDir)

    let streamTorrents = 0
    let streamBytes = 0
    for (const session of this.sessions.values()) {
      if (session.removed || session.download) continue
      if (this.state.library.some((entry) => entry.infoHash === session.infoHash)) continue
      const torrent = session.torrent
      if (!torrent || torrent.destroyed) continue
      streamTorrents += 1
      streamBytes += Number(torrent.downloaded) || 0
    }

    return {
      dataPath: this.dataDir,
      downloadsPath: this.downloadDir,
      transcode: { files: transcode.files, bytes: transcode.bytes },
      probe: { entries: this._probeStore.size },
      stream: { torrents: streamTorrents, bytes: streamBytes }
    }
  }

  /**
   * Remove cached data. target: 'transcode' | 'probe' | 'stream' | 'all'.
   * keepInfoHash protects the torrent that is currently playing.
   * Downloads, Library files and saved .torrent files are never touched.
   */
  async clearCache (target = 'all', { keepInfoHash = null } = {}) {
    const clearTranscode = target === 'all' || target === 'transcode'
    const clearProbe = target === 'all' || target === 'probe'
    const clearStream = target === 'all' || target === 'stream'
    if (!clearTranscode && !clearProbe && !clearStream) throw new Error('Unknown cache to clear.')

    if (clearTranscode) {
      let names = []
      try { names = await fs.readdir(this.transcodesDir) } catch {}
      for (const name of names) {
        if (name.endsWith('.tmp')) continue
        const fullPath = path.join(this.transcodesDir, name)
        if (this._transcodeJobs.has(fullPath)) continue
        await fs.unlink(fullPath).catch(() => {})
      }
      this._subtitleCache.clear()
    }

    if (clearProbe) {
      this._probeCache.clear()
      this._probeStore.clear()
      this._onlineSubtitles.clear()
      await fs.unlink(this.probeCacheFile).catch(() => {})
    }

    if (clearStream) {
      for (const session of [...this.sessions.values()]) {
        if (session.removed || session.download) continue
        if (session.infoHash === keepInfoHash) continue
        if (this.state.library.some((entry) => entry.infoHash === session.infoHash)) continue
        const torrent = session.torrent
        if (!torrent || torrent.destroyed || !this.client) continue

        session.removed = true
        this.sessions.delete(session.infoHash)
        this._clearMetadataTimeout(session)
        try {
          await this.client.remove(torrent, { destroyStore: true })
        } catch (error) {
          this._logError('could not clear stream cache', error)
        }
      }
    }

    this._queueUpdate()
    return this.getCacheInfo()
  }

  // ---------------------------------------------------------------- snapshot

  getSnapshot () {
    const library = this.state.library
      .map((entry) => {
        const exists = this._entryExists(entry)
        const canPlay = exists && entry.mediaType === 'video' && (isStreamableVideo(entry.fileName) || entry.source === 'local')
        const localPoster = entry.posterPath && this._fileExists(entry.posterPath)
          ? `${this._mediaBase}/poster/${encodeURIComponent(entry.id)}`
          : null
        return {
          ...entry,
          progress: Number.isFinite(entry.progress) && entry.progress > 0 ? entry.progress : null,
          duration: Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : null,
          lastPlayedAt: entry.lastPlayedAt || null,
          exists,
          canPlay,
          url: exists ? `${this._mediaBase}/local/${encodeURIComponent(entry.id)}` : null,
          posterUrl: localPoster || entry.posterUrl || null
        }
      })
      .sort((a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime())

    const torrents = [...this.sessions.values()]
      .map((session) => this._sessionSnapshot(session))
      .sort((a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime())

    return {
      app: {
        version: this.appVersion,
        downloadsDir: this.downloadDir,
        platform: process.platform
      },
      torrents,
      library,
      savedTitles: this.state.savedTitles
    }
  }

  _downloadedBytes (file) {
    if (file.done) return file.length
    const cached = this._fileProgressCache.get(file)
    const now = Date.now()
    if (cached && now - cached.at < 1000) return cached.bytes
    // WebTorrent calculates file.downloaded by scanning its pieces.
    const bytes = file.downloaded
    this._fileProgressCache.set(file, { at: now, bytes })
    return bytes
  }

  _libraryPlaybackFor (session) {
    const libraryPlayback = new Map()
    for (const entry of this.state.library) {
      if (entry.infoHash === session.infoHash && Number.isFinite(entry.progress) && entry.progress > 0) {
        libraryPlayback.set(entry.fileIndex, entry)
      }
    }
    return libraryPlayback
  }

  _fileSnapshot (session, file, index, selected, downloaded, libraryPlayback) {
    const bytes = selected.has(index) ? this._downloadedBytes(file) : (file.done ? file.length : 0)
    if (selected.has(index)) downloaded.set(index, bytes)
    return {
      index,
      name: file.name,
      path: file.path,
      length: file.length,
      type: file.type,
      isVideo: isVideoFile(file.name),
      isAudio: isAudioFile(file.name),
      canStream: isStreamableVideo(file.name),
      progress: file.length ? clamp01(bytes / file.length) : 0,
      done: Boolean(file.done),
      playback: this._playbackForTorrent(session.infoHash, index, libraryPlayback)
    }
  }

  _sessionSnapshot (session) {
    const torrent = session.torrent && !session.torrent.destroyed ? session.torrent : null
    const ready = Boolean(session.ready && torrent && torrent.ready && !session.removed)
    const download = session.download
    const selected = new Set(download?.fileIndices || [])
    const downloaded = new Map()
    const libraryPlayback = this._libraryPlaybackFor(session)

    const files = ready
      ? torrent.files
          .slice(0, MAX_SNAPSHOT_FILES)
          .map((file, index) => this._fileSnapshot(session, file, index, selected, downloaded, libraryPlayback))
      : []

    let downloadSnapshot = null

    if (download) {
      const fileIndices = [...download.fileIndices]
      const meta = download.filesMeta || []

      let totalBytes = 0
      let downloadedBytes = 0
      if (ready) {
        for (const index of fileIndices) {
          const file = torrent.files[index]
          if (!file) continue
          totalBytes += file.length
          const bytes = selected.has(index)
            ? (downloaded.has(index) ? downloaded.get(index) : this._downloadedBytes(file))
            : (file.done ? file.length : 0)
          downloadedBytes += bytes
        }
      } else {
        totalBytes = meta.reduce((sum, item) => sum + (item.length || 0), 0)
      }

      let title = session.name
      if (fileIndices.length === 1) {
        const metaForFile = meta.find((item) => item.index === fileIndices[0])
        const fileForIndex = ready ? torrent.files[fileIndices[0]] : null
        const fileName = fileForIndex?.name || metaForFile?.fileName || meta[0]?.fileName
        if (fileName) title = displayTitle(fileName)
      }

      const speed = ready && download.status === 'downloading' ? torrent.downloadSpeed : 0
      const remaining = Math.max(totalBytes - downloadedBytes, 0)
      const etaMs = speed > 0 ? (remaining / speed) * 1000 : null
      const queuedSessions = download.status === 'queued' ? this._queuedSessions() : []
      const queuePosition = download.status === 'queued'
        ? queuedSessions.findIndex((item) => item.infoHash === session.infoHash) + 1
        : null

      downloadSnapshot = {
        status: download.status,
        queuePosition,
        queueLength: download.status === 'queued' ? queuedSessions.length : null,
        title,
        fileIndices,
        fileCount: fileIndices.length,
        startedAt: download.startedAt,
        totalLength: totalBytes,
        downloadedBytes,
        progress: totalBytes > 0 ? clamp01(downloadedBytes / totalBytes) : 0,
        speed,
        etaMs,
        peers: ready ? torrent.numPeers : 0
      }
    }

    return {
      id: session.infoHash,
      infoHash: session.infoHash,
      name: session.name,
      entity: session.entity || null,
      status: session.status,
      error: session.error,
      ready,
      addedAt: session.addedAt,
      totalLength: ready ? torrent.length : 0,
      peers: torrent ? torrent.numPeers : 0,
      speed: torrent ? torrent.downloadSpeed : 0,
      files,
      filesTotal: ready ? torrent.files.length : 0,
      filesTruncated: ready && torrent.files.length > files.length,
      download: downloadSnapshot,
      peerRetryAt: torrent?.discovery?.tracker && !torrent.numPeers ? this._peerRetryAt(session) : null
    }
  }

  getTorrentFiles (infoHash) {
    const session = this.sessions.get(String(infoHash))
    if (!session || session.removed) throw new Error('This torrent is not active.')
    const torrent = session.torrent && !session.torrent.destroyed ? session.torrent : null
    if (!session.ready || !torrent || !torrent.ready) {
      return { files: [], filesTotal: 0, filesTruncated: false }
    }
    const selected = new Set(session.download?.fileIndices || [])
    const downloaded = new Map()
    const libraryPlayback = this._libraryPlaybackFor(session)
    const files = torrent.files.map((file, index) => this._fileSnapshot(session, file, index, selected, downloaded, libraryPlayback))
    return { files, filesTotal: torrent.files.length, filesTruncated: false }
  }

  // ---------------------------------------------------------------- helpers

  _absForRelative (relativePath) {
    if (typeof relativePath !== 'string' || relativePath.length === 0) return null
    const root = this.downloadDir
    const full = path.resolve(root, relativePath)
    if (full !== root && !full.startsWith(root + path.sep)) return null
    return full
  }

  _entryAbsolutePath (entry) {
    if (entry?.source === 'local') {
      const localPath = typeof entry.localPath === 'string' ? entry.localPath : ''
      if (!localPath || !path.isAbsolute(localPath) || !isVideoFile(path.basename(localPath))) return null
      return localPath
    }
    return this._absForRelative(entry?.relativePath)
  }

  _entryExists (entry) {
    if (entry?.source === 'local') {
      const absolutePath = this._entryAbsolutePath(entry)
      return Boolean(absolutePath && existsSync(absolutePath))
    }
    return this._fileExists(entry.relativePath)
  }

  _queueUpdate () {
    if (this._destroyed || this._updateScheduled) return
    this._updateScheduled = true
    setImmediate(() => {
      this._updateScheduled = false
      if (this._destroyed) return
      this._lastUpdateAt = Date.now()
      this.emit('update', this.getSnapshot())
    })
  }

  _log (...args) {
    if (process.env.STREAMI_DEBUG) console.log('[streami]', ...args)
  }

  _logError (...args) {
    console.error('[streami]', ...args)
  }
}

export default TorrentService
