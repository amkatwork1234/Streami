// Catalog and torrent-option discovery.
//
// Streami has no backend: these functions call public JSON services directly
// from the main process (the sandboxed renderer cannot make cross-origin
// requests). Cinemeta provides movie metadata (IMDb ids, posters, plots) and
// Torrentio provides a list of torrents for a movie id. Nothing is indexed or
// stored by Streami itself.
//
// The fetch implementation is injected because the Electron main process uses
// Chromium's networking (net.fetch), while plain Node uses the global fetch.

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
const TORRENTIO_BASE = 'https://torrentio.strem.fun'
const REQUEST_TIMEOUT_MS = 20000
const MAX_OPTIONS = 300
const CATALOG_PAGE_SIZE = 50

const CATALOGS = {
  top: 'Popular',
  imdbRating: 'Top rated'
}

const MEDIA_TYPES = new Set(['movie', 'series'])

function cleanMessage (error, fallback) {
  const raw = typeof error === 'string' ? error : error?.message
  if (!raw) return fallback
  return String(raw).replace(/^Error:\s*/i, '').slice(0, 300)
}

function isImdbId (value) {
  return /^tt\d{5,}$/.test(String(value || ''))
}

function requireImdbId (value) {
  if (!isImdbId(value)) throw new Error('That movie id is not valid.')
  return String(value)
}

function requireMediaType (value) {
  const type = String(value || 'movie')
  if (!MEDIA_TYPES.has(type)) throw new Error('That media type is not valid.')
  return type
}

// A movie id (tt1234567) or a series episode id (tt1234567:1:2).
function requireVideoId (value) {
  const id = String(value || '')
  if (!/^tt\d{5,}(:\d+:\d+)?$/.test(id)) throw new Error('That video id is not valid.')
  return id
}

function normalizeListMeta (meta) {
  if (!meta || typeof meta !== 'object') return null
  const id = String(meta.imdb_id || meta.id || '')
  if (!isImdbId(id)) return null
  return {
    id,
    type: meta.type === 'series' ? 'series' : 'movie',
    name: String(meta.name || 'Untitled'),
    year: String(meta.releaseInfo || meta.year || ''),
    poster: typeof meta.poster === 'string' ? meta.poster : null,
    rating: meta.imdbRating ? String(meta.imdbRating) : null
  }
}

function normalizeVideos (videos) {
  if (!Array.isArray(videos)) return []
  return videos
    .map((video) => {
      const id = String(video?.id || '')
      const season = Number(video?.season)
      const episode = Number(video?.episode ?? video?.number)
      if (!/^tt\d{5,}:\d+:\d+$/.test(id) || !Number.isInteger(season) || !Number.isInteger(episode)) return null
      return {
        id,
        season,
        episode,
        name: String(video.name || `Episode ${episode}`),
        released: String(video.released || video.firstAired || '')
      }
    })
    .filter(Boolean)
    .sort((a, b) => a.season - b.season || a.episode - b.episode)
}

function buildMagnet (infoHash, displayName, trackers) {
  const parts = [`xt=urn:btih:${infoHash}`]
  if (displayName) parts.push(`dn=${encodeURIComponent(displayName)}`)
  for (const tracker of trackers) parts.push(`tr=${encodeURIComponent(tracker)}`)
  return `magnet:?${parts.join('&')}`
}

function qualityOf (label) {
  if (/(^|[^a-z0-9])(2160p|4k|uhd)([^a-z0-9]|$)/i.test(label)) return '4K'
  if (/(^|[^a-z0-9])1080p([^a-z0-9]|$)/i.test(label)) return '1080p'
  if (/(^|[^a-z0-9])720p([^a-z0-9]|$)/i.test(label)) return '720p'
  if (/(^|[^a-z0-9])(480p|360p|sd)([^a-z0-9]|$)/i.test(label)) return 'SD'
  return 'Other'
}

export function createCatalogService ({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.')

  async function fetchJson (url) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { accept: 'application/json', 'user-agent': 'Streami/1.0' }
      })
      if (!response.ok) throw new Error(`The service answered with HTTP ${response.status}.`)
      return await response.json()
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('The service took too long to answer. Check your connection and try again.')
      throw new Error(cleanMessage(error, 'Could not reach the catalog service.'))
    } finally {
      clearTimeout(timer)
    }
  }

  function getCatalogs () {
    return Object.entries(CATALOGS).map(([id, name]) => ({ id, name }))
  }

  // Extras must follow the manifest's order: genre, search, skip.
  function catalogUrl (type, catalogId, { genre = '', search = '', skip = 0 } = {}) {
    const extras = []
    if (genre) extras.push(`genre=${encodeURIComponent(genre)}`)
    if (search) extras.push(`search=${encodeURIComponent(search)}`)
    if (skip > 0) extras.push(`skip=${Math.floor(skip)}`)
    return `${CINEMETA_BASE}/catalog/${type}/${catalogId}${extras.length ? `/${extras.join('&')}` : ''}.json`
  }

  function requireGenre (value) {
    const genre = String(value || '').trim().slice(0, 40)
    if (!genre) return ''
    if (!/^[a-z0-9 &+.-]+$/i.test(genre)) throw new Error('That genre is not valid.')
    return genre
  }

  async function fetchCatalogPage (mediaType = 'movie', catalogId = 'top', genre = '', { skip = 0 } = {}) {
    const type = requireMediaType(mediaType)
    if (!Object.hasOwn(CATALOGS, catalogId)) throw new Error('That catalog does not exist.')
    const offset = Math.max(0, Math.floor(Number(skip) || 0))
    const payload = await fetchJson(catalogUrl(type, catalogId, { genre: requireGenre(genre), skip: offset }))
    const metas = Array.isArray(payload?.metas) ? payload.metas : []
    const items = metas.map(normalizeListMeta).filter(Boolean)
    const hasMore = typeof payload?.hasMore === 'boolean' ? payload.hasMore : metas.length >= CATALOG_PAGE_SIZE
    return { items, hasMore, nextSkip: offset + metas.length }
  }

  async function fetchCatalog (mediaType = 'movie', catalogId = 'top', genre = '', options = {}) {
    const page = await fetchCatalogPage(mediaType, catalogId, genre, options)
    return page.items
  }

  async function searchCatalog (mediaType, query, genre = '') {
    const type = requireMediaType(mediaType)
    const text = String(query || '').trim().slice(0, 120)
    if (!text) throw new Error('Type something to search for.')
    const payload = await fetchJson(catalogUrl(type, 'top', { genre: requireGenre(genre), search: text }))
    const metas = Array.isArray(payload?.metas) ? payload.metas : []
    return metas.map(normalizeListMeta).filter(Boolean)
  }

  async function fetchMeta (mediaType, imdbId) {
    const type = requireMediaType(mediaType)
    const id = requireImdbId(imdbId)
    const payload = await fetchJson(`${CINEMETA_BASE}/meta/${type}/${id}.json`)
    const meta = payload?.meta
    if (!meta || typeof meta !== 'object') throw new Error('This title has no details.')

    const genres = Array.isArray(meta.genres || meta.genre) ? (meta.genres || meta.genre) : []
    return {
      id,
      type,
      name: String(meta.name || 'Untitled'),
      year: String(meta.releaseInfo || meta.year || ''),
      poster: typeof meta.poster === 'string' ? meta.poster : null,
      background: typeof meta.background === 'string' ? meta.background : null,
      description: typeof meta.description === 'string' ? meta.description : '',
      runtime: typeof meta.runtime === 'string' ? meta.runtime : '',
      rating: meta.imdbRating ? String(meta.imdbRating) : null,
      genres: genres.map((genre) => String(genre)).slice(0, 6),
      cast: Array.isArray(meta.cast) ? meta.cast.map(String).slice(0, 6) : [],
      director: Array.isArray(meta.director) ? meta.director.map(String).slice(0, 3) : [],
      videos: normalizeVideos(meta.videos)
    }
  }

  async function fetchStreams (videoId) {
    const id = requireVideoId(videoId)
    const kind = id.includes(':') ? 'series' : 'movie'
    const payload = await fetchJson(`${TORRENTIO_BASE}/stream/${kind}/${id}.json`)
    const streams = Array.isArray(payload?.streams) ? payload.streams : []

    const options = []
    const seen = new Set()

    for (const stream of streams) {
      if (!stream || typeof stream.infoHash !== 'string') continue
      const infoHash = stream.infoHash.toLowerCase()
      if (!/^[a-f0-9]{40}$/.test(infoHash)) continue

      const fileIdx = Number.isInteger(stream.fileIdx) ? stream.fileIdx : null
      const key = `${infoHash}:${fileIdx ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)

      const title = String(stream.title || '')
      const lines = title.split('\n').map((line) => line.trim()).filter(Boolean)
      const releaseName = lines[0] || String(stream.name || '').split('\n').filter(Boolean).pop() || 'Torrent'
      const seeders = Number((/👤\s*(\d+)/.exec(title) || [])[1] || 0)
      const sizeText = ((/💾\s*([^👤⚙️\n]+)/.exec(title) || [])[1] || '').trim()
      const provider = ((/⚙️\s*([^👤💾\n]+)/.exec(title) || [])[1] || '').trim()
      const fileName = stream.behaviorHints?.filename ? String(stream.behaviorHints.filename) : ''
      const quality = qualityOf(`${stream.name || ''} ${releaseName} ${fileName}`)

      const trackers = Array.isArray(stream.sources)
        ? stream.sources
            .filter((source) => typeof source === 'string' && source.startsWith('tracker:'))
            .map((source) => source.slice('tracker:'.length))
            .slice(0, 12)
        : []

      options.push({
        key,
        infoHash,
        fileIdx,
        releaseName,
        fileName,
        quality,
        seeders,
        sizeText,
        provider,
        magnet: buildMagnet(infoHash, fileName || releaseName, trackers)
      })

      if (options.length >= MAX_OPTIONS) break
    }

    options.sort((a, b) => b.seeders - a.seeders)
    return options
  }

  return { getCatalogs, fetchCatalog, fetchCatalogPage, searchCatalog, fetchMeta, fetchStreams }
}
