// Anime discovery through AniList, mapped onto IMDb ids so Torrentio can
// return torrents (it only understands IMDb-style ids).
//
// AniList: https://graphql.anilist.co (GraphQL, no API key)
// IMDb ids come from a Cinemeta title search, which is a heuristic: anime
// episode numbering rarely matches IMDb seasons exactly, so episode torrents
// are best-effort (season 1 is assumed).

const ANILIST_API = 'https://graphql.anilist.co'
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io'
const REQUEST_TIMEOUT_MS = 20000
const MAX_EPISODES = 100

const LIST_QUERY = `
query ($page: Int, $search: String, $sort: [MediaSort], $genre: String) {
  Page(page: $page, perPage: 40) {
    pageInfo { hasNextPage }
    media(type: ANIME, sort: $sort, search: $search, genre: $genre, isAdult: false) {
      id
      title { romaji english }
      startDate { year }
      coverImage { large medium }
      averageScore
      episodes
      format
    }
  }
}`

const META_QUERY = `
query ($id: Int) {
  Media(id: $id, type: ANIME) {
    id
    title { romaji english }
    description
    startDate { year }
    coverImage { large medium }
    averageScore
    episodes
    format
    genres
    duration
  }
}`

function cleanMessage (error, fallback) {
  const raw = typeof error === 'string' ? error : error?.message
  if (!raw) return fallback
  return String(raw).replace(/^Error:\s*/i, '').slice(0, 300)
}

function normalizeTitle (value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function requireGenre (value) {
  const genre = String(value || '').trim().slice(0, 40)
  if (!genre) return ''
  if (!/^[a-z0-9 &+.-]+$/i.test(genre)) throw new Error('That genre is not valid.')
  return genre
}

function titleOf (media) {
  return String(media?.title?.english || media?.title?.romaji || 'Untitled')
}

function stripHtml (value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeAnime (media) {
  if (!media || !Number.isInteger(media.id)) return null
  return {
    id: `anilist:${media.id}`,
    type: media.format === 'MOVIE' ? 'movie' : 'series',
    name: titleOf(media),
    year: media.startDate?.year ? String(media.startDate.year) : '',
    poster: media.coverImage?.large || media.coverImage?.medium || null,
    rating: Number.isFinite(media.averageScore) ? (media.averageScore / 10).toFixed(1) : null,
    episodes: Number.isInteger(media.episodes) ? media.episodes : null,
    format: media.format || null
  }
}

export function createAnimeService ({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A fetch implementation is required.')

  async function request (url, init) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    const started = Date.now()
    const debug = process.env.STREAMI_DEBUG
    if (debug) console.log('[streami] anime request', init?.method || 'GET', url)
    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal })
      if (debug) console.log('[streami] anime response', response.status, `${Date.now() - started}ms`)
      if (!response.ok) {
        let detail = ''
        try {
          const body = await response.json()
          detail = body?.errors?.[0]?.message || ''
        } catch {}
        throw new Error(detail || `The service answered with HTTP ${response.status}.`)
      }
      return await response.json()
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('The anime service took too long to answer.')
      throw new Error(cleanMessage(error, 'Could not reach the anime service.'))
    } finally {
      clearTimeout(timer)
    }
  }

  function graphql (query, variables) {
    return request(ANILIST_API, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ query, variables })
    })
  }

  function getJson (url) {
    return request(url, { headers: { accept: 'application/json' } })
  }

  async function listAnimePage ({ search = '', sort = 'popular', page = 1, genre = '' } = {}) {
    const text = String(search || '').trim().slice(0, 120)
    const pageNumber = Math.max(1, Math.floor(Number(page) || 1))
    const variables = {
      page: pageNumber,
      search: text || undefined,
      genre: requireGenre(genre) || undefined,
      sort: [sort === 'score' ? 'SCORE_DESC' : 'POPULARITY_DESC']
    }
    const payload = await graphql(LIST_QUERY, variables)
    const media = Array.isArray(payload?.data?.Page?.media) ? payload.data.Page.media : []
    const items = media.map(normalizeAnime).filter(Boolean)
    return {
      items,
      hasMore: Boolean(payload?.data?.Page?.pageInfo?.hasNextPage),
      page: pageNumber
    }
  }

  async function listAnime (options = {}) {
    const page = await listAnimePage(options)
    return page.items
  }

  /** Best Cinemeta match for a title: exact name and year score highest. */
  async function resolveImdb (title, year, preferSeries) {
    const types = preferSeries ? ['series', 'movie'] : ['movie', 'series']
    const wanted = normalizeTitle(title)
    let best = null
    let bestScore = 0

    for (const type of types) {
      let metas = []
      try {
        const payload = await getJson(`${CINEMETA_BASE}/catalog/${type}/top/search=${encodeURIComponent(title)}.json`)
        metas = Array.isArray(payload?.metas) ? payload.metas : []
      } catch {
        continue
      }
      for (const meta of metas) {
        const id = String(meta?.imdb_id || meta?.id || '')
        if (!/^tt\d{5,}$/.test(id)) continue
        const name = normalizeTitle(meta?.name)
        let score = 0
        if (name === wanted) score += 60
        else if (name.includes(wanted) || wanted.includes(name)) score += 25
        else continue
        const metaYear = String(meta?.releaseInfo || meta?.year || '')
        if (year && metaYear.startsWith(String(year))) score += 40
        if (score > bestScore) {
          bestScore = score
          best = { imdbId: id, type: meta?.type === 'series' ? 'series' : type, name: String(meta?.name || title) }
        }
      }
      if (best && bestScore >= 90) break
    }

    return bestScore >= 25 ? best : null
  }

  async function getAnimeMeta (rawId) {
    const match = /^anilist:(\d+)$/.exec(String(rawId || ''))
    if (!match) throw new Error('That anime id is not valid.')

    const payload = await graphql(META_QUERY, { id: Number(match[1]) })
    const media = payload?.data?.Media
    if (!media) throw new Error('This anime has no details.')

    const preferSeries = media.format !== 'MOVIE'
    const resolved = await resolveImdb(titleOf(media), media.startDate?.year, preferSeries)
    const episodes = Number.isInteger(media.episodes) ? Math.min(media.episodes, MAX_EPISODES) : null

    const videos = resolved?.type === 'series' && episodes
      ? Array.from({ length: episodes }, (_, index) => ({
          id: `${resolved.imdbId}:1:${index + 1}`,
          season: 1,
          episode: index + 1,
          name: `Episode ${index + 1}`,
          released: ''
        }))
      : []

    return {
      id: `anilist:${media.id}`,
      type: preferSeries ? 'series' : 'movie',
      name: titleOf(media),
      year: media.startDate?.year ? String(media.startDate.year) : '',
      poster: media.coverImage?.large || media.coverImage?.medium || null,
      description: stripHtml(media.description),
      genres: Array.isArray(media.genres) ? media.genres.slice(0, 6) : [],
      rating: Number.isFinite(media.averageScore) ? (media.averageScore / 10).toFixed(1) : null,
      runtime: Number.isInteger(media.duration) ? `${media.duration} min` : '',
      imdbId: resolved?.imdbId || null,
      imdbType: resolved?.type || null,
      videos
    }
  }

  return { listAnime, listAnimePage, getAnimeMeta }
}
