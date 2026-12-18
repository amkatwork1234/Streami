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

const STATE_VERSION = 1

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
const UNSUPPORTED_AUDIO_CODECS = new Set(['ac3', 'eac3', 'dts', 'dtshd', 'truehd', 'mlp'])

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

function httpError (statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * Parse a single HTTP byte range. Returns null when the range cannot be served.
 */
export function parseRangeHeader (header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!match) return null

  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return null

  let start
  let end

  if (rawStart === '') {
    const suffixLength = Number(rawEnd)
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null
    start = Math.max(size - suffixLength, 0)
    end = size - 1
  } else {
    start = Number(rawStart)
    if (!Number.isSafeInteger(start)) return null
    end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1)
    if (!Number.isSafeInteger(end) || start >= size || start > end) return null
  }

  return { start, end }
}

export class TorrentService extends EventEmitter {
  constructor ({ dataDir, downloadDir, appVersion = '1.0.0' }) {
    super()
    this.dataDir = path.resolve(dataDir)
    this.downloadDir = path.resolve(downloadDir)
    this.torrentsDir = path.join(this.dataDir, 'torrents')
    this.transcodesDir = path.join(this.dataDir, 'transcodes')
    this.stateFile = path.join(this.dataDir, 'state.json')
    this.appVersion = appVersion
    this._ffmpegPath = resolveFfmpegPath()
    this._probeCache = new Map()
    this._transcodeJobs = new Map()

    this.state = { version: STATE_VERSION, downloads: [], library: [] }
    this.sessions = new Map()
    this.client = null
    this._server = null
    this._mediaBase = null
    this._token = crypto.randomBytes(18).toString('hex')
    this._updateTimer = null
    this._updateScheduled = false
    this._saveChain = Promise.resolve()
    this._destroyed = false
  }

  // ---------------------------------------------------------------- lifecycle

  async init () {
    await fs.mkdir(this.downloadDir, { recursive: true })
    await fs.mkdir(this.torrentsDir, { recursive: true })
    await fs.mkdir(this.transcodesDir, { recursive: true })
    await this._loadState()
    this._pruneLibrary()
    await this._startMediaServer()

    // uTP is disabled on purpose: WebTorrent prefers uTP for every IPv4 peer,
    // and when uTP connections stall the torrent waits out each timeout before
    // falling back to TCP. Plain TCP connects far more reliably here and keeps
    // DHT and tracker traffic healthy, so peers and metadata are found quickly.
    this.client = new WebTorrent({
      maxConns: 80,
      utp: false,
      tracker: { announce: DEFAULT_TRACKERS }
    })
    this.client.on('error', (error) => this._onClientError(error))

    this._updateTimer = setInterval(() => {
      if (this.sessions.size > 0) this._queueUpdate()
    }, 500)

    for (const record of [...this.state.downloads]) {
      await this._resumeRecord(record)
    }

    await this._saveState()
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
  }

  // ---------------------------------------------------------------- state store

  async _loadState () {
    const fresh = { version: STATE_VERSION, downloads: [], library: [] }
    try {
      const raw = await fs.readFile(this.stateFile, 'utf8')
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') throw new Error('Invalid state file')

      const downloads = Array.isArray(parsed.downloads)
        ? parsed.downloads.filter((item) => item && typeof item.infoHash === 'string' && Array.isArray(item.fileIndices))
        : []
      const library = Array.isArray(parsed.library)
        ? parsed.library.filter((item) => item && typeof item.id === 'string' && typeof item.relativePath === 'string' && typeof item.infoHash === 'string')
        : []

      this.state = { version: STATE_VERSION, downloads, library }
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
      const absolutePath = this._absForRelative(entry.relativePath)
      if (absolutePath && existsSync(absolutePath)) {
        kept.push(entry)
      } else {
        this._log('removing missing library entry', entry.relativePath)
      }
    }
    this.state.library = kept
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
      fileIndices: [...download.fileIndices],
      filesMeta: download.filesMeta || []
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
        await this._serveTranscodedStream(req, res, sourceUrl)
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
          createStream: (options) => file.createReadStream(options)
        })
        return
      }

      if (route.startsWith('local/')) {
        const id = decodeURIComponent(route.slice('local/'.length))
        const entry = this.state.library.find((item) => item.id === id)
        if (!entry) throw httpError(404, 'This video is not in your Library.')

        const absolutePath = this._absForRelative(entry.relativePath)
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
        // full range/seeking support.
        const probe = await this._probeMedia(absolutePath, `local:${entry.id}:${stat.size}:${stat.mtimeMs}`)
        if (probe?.needsAudioTranscode && this._ffmpegPath) {
          const cached = this._transcodeCachePath(entry)
          if (existsSync(cached)) {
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
          await this._serveTranscodedStream(req, res, absolutePath, cached)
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
      if (!range) {
        res.writeHead(416, {
          'Content-Range': `bytes */${length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }
      start = range.start
      end = range.end
      partial = true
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
    const cleanup = () => {
      if (closed) return
      closed = true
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
  _probeMedia (input, cacheKey) {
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
        resolve(value)
      }

      const timer = setTimeout(() => finish(null), 15000)
      child.stderr.on('data', (chunk) => {
        output += chunk.toString()
        if (output.length > 200000) output = output.slice(-100000)
      })
      child.on('error', () => finish(null))
      child.on('close', () => {
        const streams = [...output.matchAll(/Stream #\d+:\d+[^\n]*?: (Video|Audio): ([a-zA-Z0-9_]+)/g)]
          .map((match) => ({ kind: match[1].toLowerCase(), codec: match[2].toLowerCase() }))
        const video = streams.find((stream) => stream.kind === 'video')
        const audio = streams.find((stream) => stream.kind === 'audio')
        finish({
          videoCodec: video?.codec || null,
          audioCodec: audio?.codec || null,
          needsAudioTranscode: Boolean(audio && UNSUPPORTED_AUDIO_CODECS.has(audio.codec))
        })
      })
    })

    if (cacheKey) this._probeCache.set(cacheKey, promise)
    return promise
  }

  _transcodeCachePath (entry) {
    const hash = String(entry.infoHash || 'file').replace(/[^a-z0-9]/gi, '')
    return path.join(this.transcodesDir, `${hash}-${entry.fileIndex}.mp4`)
  }

  _streamTranscodeArgs (input) {
    return [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', input,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'copy',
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
  _serveTranscodedStream (req, res, sourceInput, cacheTarget = null) {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    const ffmpeg = this._ffmpegPath
    const child = spawn(ffmpeg, this._streamTranscodeArgs(sourceInput), { stdio: ['ignore', 'pipe', 'pipe'] })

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
    })

    const abort = () => kill()
    res.on('close', abort)
    req.on('aborted', abort)
  }

  // ---------------------------------------------------------------- adding torrents

  async addMagnet (rawMagnet) {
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

    return this._startSession(parsed, magnet)
  }

  async addTorrentFile (buffer) {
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

    return this._startSession(parsed, bytes)
  }

  async _startSession (parsed, source) {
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
      ready: false,
      fileListeners: false,
      resumeRecord: null,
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
      torrent.on('error', (error) => this._onTorrentError(session, error))
      torrent.on('warning', (error) => this._log('torrent warning', error?.message))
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
        status: record.status === 'paused' ? 'paused' : 'downloading',
        startedAt: record.startedAt || new Date().toISOString(),
        filesMeta: Array.isArray(record.filesMeta) ? record.filesMeta : []
      },
      ready: false,
      fileListeners: false,
      resumeRecord: record,
      finalizing: false,
      removed: false
    }
    this.sessions.set(infoHash, session)

    if (!existsSync(torrentFile)) {
      session.status = 'error'
      session.error = 'The torrent data for this download is missing. Remove it and add the torrent again.'
      session.download.status = 'error'
      return
    }

    try {
      const torrent = this.client.add(torrentFile, { path: this.downloadDir, deselect: true }, () => {
        this._onTorrentReady(session)
      })
      session.torrent = torrent
      torrent.on('error', (error) => this._onTorrentError(session, error))
      torrent.on('warning', (error) => this._log('torrent warning', error?.message))
    } catch (error) {
      session.status = 'error'
      session.error = cleanMessage(error, 'Could not resume this download.')
      session.download.status = 'error'
    }
  }

  async _persistTorrentFile (session) {
    const target = path.join(this.torrentsDir, `${session.infoHash}.torrent`)
    if (existsSync(target)) return
    const data = session.torrent?.torrentFile
    if (!data) return
    await fs.writeFile(target, Buffer.from(data))
  }

  _onTorrentReady (session) {
    if (session.removed || this._destroyed) return
    const torrent = session.torrent
    if (!torrent || torrent.destroyed) return

    session.ready = true
    session.name = torrent.name || session.name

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
  }

  _onTorrentError (session, error) {
    if (session.removed || this._destroyed) return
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
      session.download = {
        fileIndices: [],
        status: 'downloading',
        startedAt: new Date().toISOString(),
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

    if (download.status !== 'paused') {
      for (const index of added) {
        try {
          torrent.files[index].select()
        } catch (error) {
          this._logError('could not select file', error)
        }
      }
      download.status = 'downloading'
      session.status = 'downloading'
      if (torrent.paused) {
        try {
          torrent.resume()
        } catch {}
      }
    } else {
      session.status = 'paused'
    }

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    setImmediate(() => this._checkDownloadComplete(session))

    return {
      infoHash: session.infoHash,
      fileIndices: [...download.fileIndices],
      status: download.status
    }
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
      return
    }

    const status = record.status === 'paused' ? 'paused' : 'downloading'
    session.download = {
      fileIndices: indices,
      status,
      startedAt: record.startedAt || new Date().toISOString(),
      filesMeta: Array.isArray(record.filesMeta) ? record.filesMeta : []
    }

    if (status === 'paused') {
      // Keep peer discovery alive while paused. A paused WebTorrent torrent
      // discards newly found peers, which would leave Resume with no swarm.
      session.status = 'paused'
    } else {
      for (const index of indices) {
        try {
          torrent.files[index].select()
        } catch (error) {
          this._logError('could not select saved file', error)
        }
      }
      try {
        torrent.resume()
      } catch {}
      session.status = 'downloading'
    }

    this._updateDownloadRecord(session)
    this._saveState()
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

      const entry = {
        id: `${session.infoHash}:${index}`,
        infoHash: session.infoHash,
        fileIndex: index,
        title: displayTitle(file.name),
        fileName: file.name,
        relativePath: file.path,
        size: file.length,
        mediaType: isVideoFile(file.name) ? 'video' : isAudioFile(file.name) ? 'audio' : 'other',
        addedAt: now
      }

      const existingIndex = this.state.library.findIndex((item) => item.id === entry.id)
      if (existingIndex >= 0) this.state.library[existingIndex] = entry
      else this.state.library.push(entry)

      addedEntries.push(entry)
    }

    if (addedEntries.length === 0) {
      throw new Error('The downloaded files could not be found on disk.')
    }

    this.state.downloads = this.state.downloads.filter((item) => item.infoHash !== session.infoHash)

    session.removed = true
    this.sessions.delete(session.infoHash)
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
    return { status: 'paused' }
  }

  async resumeDownload (infoHash) {
    const session = this._requireReadySession(infoHash)
    const download = session.download
    if (!download) throw new Error('This torrent is not downloading.')
    if (download.status !== 'paused') return { status: download.status }
    if (session.finalizing) throw new Error('This download is finishing. Try again in a moment.')

    download.status = 'downloading'
    session.status = 'downloading'

    for (const index of download.fileIndices) {
      try {
        session.torrent.files[index]?.select()
      } catch (error) {
        this._logError('could not resume file', error)
      }
    }
    try {
      session.torrent.resume()
    } catch {}

    this._updateDownloadRecord(session)
    await this._saveState()
    this._queueUpdate()
    setImmediate(() => this._checkDownloadComplete(session))
    return { status: 'downloading' }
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

    if (hadDownload) {
      this.state.downloads = this.state.downloads.filter((item) => item.infoHash !== hash)
      await this._saveState()
    }

    if (torrent && !torrent.destroyed && this.client) {
      try {
        await this.client.remove(torrent, { destroyStore: canDestroyStore })
      } catch (error) {
        this._logError('could not remove torrent', error)
      }
    } else if (canDestroyStore) {
      await this._deletePartialFiles(session)
    }

    this._queueUpdate()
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

  async streamFile (infoHash, fileIndex) {
    const session = this._requireReadySession(infoHash)

    if (session.download?.status === 'paused') {
      throw new Error('Resume the download before you stream this file.')
    }

    const index = Number(fileIndex)
    const file = Number.isInteger(index) ? session.torrent.files[index] : null
    if (!file) throw new Error('This file is not in the torrent.')
    if (!isMediaFile(file.name)) throw new Error('This file is not a video or audio file.')

    const originalUrl = `${this._mediaBase}/torrent/${session.infoHash}/${index}`
    const probe = await this._probeMedia(originalUrl, `torrent:${session.infoHash}:${index}`)
    const transcode = Boolean(probe?.needsAudioTranscode && this._ffmpegPath)

    return {
      infoHash: session.infoHash,
      fileIndex: index,
      url: transcode
        ? `${this._mediaBase}/transcode/torrent/${session.infoHash}/${index}`
        : originalUrl,
      title: displayTitle(file.name),
      fileName: file.name,
      size: file.length,
      type: file.type,
      canPlay: isStreamableVideo(file.name),
      transcode,
      audioCodec: probe?.audioCodec || null
    }
  }

  // ---------------------------------------------------------------- library

  async deleteLibraryItem (id) {
    const entry = this.state.library.find((item) => item.id === String(id))
    if (!entry) throw new Error('This item is no longer in your Library.')

    const absolutePath = this._absForRelative(entry.relativePath)
    if (!absolutePath) throw new Error('The file path is not safe to delete.')

    try {
      await fs.unlink(absolutePath)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new Error(`Could not delete the file: ${cleanMessage(error)}`)
      }
    }

    this.state.library = this.state.library.filter((item) => item.id !== entry.id)
    await fs.unlink(this._transcodeCachePath(entry)).catch(() => {})
    await this._saveState()
    this._queueUpdate()
    return { id: entry.id, title: entry.title }
  }

  // ---------------------------------------------------------------- snapshot

  getSnapshot () {
    const library = this.state.library
      .map((entry) => {
        const absolutePath = this._absForRelative(entry.relativePath)
        const exists = Boolean(absolutePath && existsSync(absolutePath))
        const canPlay = exists && entry.mediaType === 'video' && isStreamableVideo(entry.fileName)
        return {
          ...entry,
          exists,
          canPlay,
          url: exists ? `${this._mediaBase}/local/${encodeURIComponent(entry.id)}` : null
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
      library
    }
  }

  _sessionSnapshot (session) {
    const torrent = session.torrent && !session.torrent.destroyed ? session.torrent : null
    const ready = Boolean(session.ready && torrent && torrent.ready && !session.removed)

    const files = ready
      ? torrent.files.map((file, index) => ({
        index,
        name: file.name,
        path: file.path,
        length: file.length,
        type: file.type,
        isVideo: isVideoFile(file.name),
        isAudio: isAudioFile(file.name),
        canStream: isStreamableVideo(file.name),
        progress: clamp01(file.progress),
        done: Boolean(file.done)
      }))
      : []

    const download = session.download
    let downloadSnapshot = null

    if (download) {
      const fileIndices = [...download.fileIndices]
      const selectedFiles = ready ? fileIndices.map((index) => torrent.files[index]).filter(Boolean) : []
      const meta = download.filesMeta || []

      let totalBytes = 0
      let downloadedBytes = 0
      if (ready) {
        for (const file of selectedFiles) {
          totalBytes += file.length
          downloadedBytes += file.done ? file.length : file.downloaded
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

      downloadSnapshot = {
        status: download.status,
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
      status: session.status,
      error: session.error,
      ready,
      addedAt: session.addedAt,
      totalLength: ready ? torrent.length : 0,
      peers: ready ? torrent.numPeers : 0,
      files,
      download: downloadSnapshot
    }
  }

  // ---------------------------------------------------------------- helpers

  _absForRelative (relativePath) {
    if (typeof relativePath !== 'string' || relativePath.length === 0) return null
    const root = this.downloadDir
    const full = path.resolve(root, relativePath)
    if (full !== root && !full.startsWith(root + path.sep)) return null
    return full
  }

  _queueUpdate () {
    if (this._destroyed || this._updateScheduled) return
    this._updateScheduled = true
    setImmediate(() => {
      this._updateScheduled = false
      if (this._destroyed) return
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
