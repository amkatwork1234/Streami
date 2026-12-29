(() => {
  'use strict'

  const FILE_PREVIEW_LIMIT = 40
  const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War', 'Western']
  const ANIME_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Ecchi', 'Fantasy', 'Horror', 'Mahou Shoujo', 'Mecha', 'Music', 'Mystery', 'Psychological', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Supernatural', 'Thriller']
  const TORRENT_QUALITIES = ['4K', '1080p', '720p', 'SD', 'Other']
  const SUBTITLE_LANGUAGES = [
    ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
    ['pt', 'Portuguese'], ['ru', 'Russian'], ['ja', 'Japanese'], ['ko', 'Korean'],
    ['zh', 'Chinese'], ['hi', 'Hindi'], ['tr', 'Turkish'], ['nl', 'Dutch'],
    ['pl', 'Polish'], ['it', 'Italian'], ['ar', 'Arabic'], ['my', 'Burmese']
  ]
  const TORRENT_SEEDER_FILTERS = [0, 1, 5, 10, 25, 50]
  const DIRECT_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac'])
  const RESUME_MIN_SECONDS = 5
  const RESUME_END_MARGIN = 10
  const PROGRESS_SAVE_INTERVAL = 5000
  const NEXT_UP_DELAY_SECONDS = 5
  const api = window.streami

  const state = {
    snapshot: null,
    snapshotKey: null,
    pendingSnapshot: null,
    renderTimer: null,
    pending: new Set(),
    pendingStream: null,
    streamGeneration: 0,
    view: 'discover',
    viewHistory: [],
    activeStream: null,
    loadedStreamKey: null,
    streamSwitch: null,
    streamLoaderMode: 'hidden',
    localPlayback: null,
    loadedLocalId: null,
    localLoaderMode: 'hidden',
    androidPlayer: {
      active: false,
      key: null,
      position: 0,
      duration: 0,
      paused: true,
      ended: false,
      speed: 1,
      audioTracks: [],
      subtitleTracks: [],
      selectedAudio: 0,
      selectedSubtitle: -1
    },
    expanded: new Set(),
    expandedSeries: new Set(),
    matching: new Set(),
    matchingAll: false,
    libraryView: {
      query: '',
      filter: 'all',
      sort: 'recent'
    },
    fileOrder: new Map(),
    fileQueries: new Map(),
    fullTorrentFiles: new Map(),
    modal: null,
    metadataMatch: null,
    subtitleSearch: null,
    torrentDetails: null,
    mediaInfo: null,
    addBusy: false,
    openBusy: false,
    discover: {
      mediaType: 'movie',
      catalog: 'top',
      genre: '',
      query: '',
      savedView: '',
      movies: [],
      loading: false,
      loadingMore: false,
      hasMore: false,
      page: 1,
      nextSkip: 0,
      error: null,
      listSeq: 0,
      selected: null,
      meta: null,
      metaLoading: false,
      metaError: null,
      titleSeq: 0,
      season: null,
      episode: null,
      streams: [],
      streamsLoading: false,
      streamsError: null,
      streamsLabel: '',
      streamFilters: { quality: '', provider: '', minSeeders: 0 },
      streamSeq: 0,
      dirty: false
    },
    playerFilesKey: null,
    libraryRenderKey: null,
    torrentCardCache: new Map(),
    audioTracksKey: null,
    localAudioTracksKey: null,
    playbackProgress: {
      stream: { started: false, lastSentAt: 0, lastPosition: 0 },
      local: { started: false, lastSentAt: 0, lastPosition: 0 }
    },
    nextUp: {
      stream: { timer: null, target: null, remaining: 0 },
      local: { timer: null, target: null, remaining: 0 }
    },
    scrollToTorrent: null,
    dragDepth: 0,
    theme: 'day',
    mse: {
      active: false,
      generation: 0,
      mediaSource: null,
      sourceBuffer: null,
      objectUrl: null,
      controller: null,
      stream: null,
      video: null,
      duration: 0,
      queue: [],
      queuedBytes: 0,
      drainWaiters: [],
      readDone: false,
      seekTarget: null,
      autoplay: true
    },
    settings: {
      info: null,
      loading: false,
      error: null,
      dirty: false,
      pending: new Set(),
      addonSettings: {}
    },
    update: {
      checking: false,
      installing: false,
      info: null,
      error: null,
      stage: null,
      downloaded: 0,
      total: null,
      percent: null,
      renderScheduled: false
    },
    addons: {
      items: [],
      loading: false,
      loaded: false,
      error: null,
      active: new Map(),
      syncing: null
    },
    subtitles: {
      stream: emptySubtitleState(),
      local: emptySubtitleState()
    }
  }

  const byId = (id) => document.getElementById(id)
  const els = {
    main: byId('main'),
    viewPlayer: byId('view-player'),
    viewDiscover: byId('view-discover'),
    viewLibrary: byId('view-library'),
    viewWatch: byId('view-watch'),
    viewSettings: byId('view-settings'),
    navDiscover: byId('nav-discover'),
    navPlayer: byId('nav-player'),
    navLibrary: byId('nav-library'),
    navSettings: byId('nav-settings'),
    navTorrentCount: byId('nav-torrent-count'),
    navLibraryCount: byId('nav-library-count'),
    downloadsPath: byId('downloads-path'),
    addForm: byId('add-form'),
    addField: byId('add-field'),
    magnetInput: byId('magnet-input'),
    magnetHint: byId('magnet-hint'),
    magnetError: byId('magnet-error'),
    addButton: byId('add-button'),
    addButtonLabel: byId('add-button-label'),
    openTorrentButton: byId('open-torrent-button'),
    playbackZone: byId('playback-zone'),
    streamVideo: byId('stream-video'),
    streamLoader: byId('stream-loader'),
    streamSpinner: byId('stream-spinner'),
    streamLoaderTitle: byId('stream-loader-title'),
    streamLoaderSub: byId('stream-loader-sub'),
    streamRetry: byId('stream-retry'),
    streamTitle: byId('stream-title'),
    streamNowPill: byId('stream-now-pill'),
    streamNowLabel: byId('stream-now-label'),
    streamSub: byId('stream-sub'),
    streamStats: byId('stream-stats'),
    streamSaveSlot: byId('stream-save-slot'),
    streamSubtitleSelect: byId('stream-subtitle-select'),
    streamSubtitleSave: byId('stream-subtitle-save'),
    streamSubtitleTranslate: byId('stream-subtitle-translate'),
    streamSubtitleExport: byId('stream-subtitle-export'),
    streamAudioGroup: byId('stream-audio-group'),
    streamAudioSelect: byId('stream-audio-select'),
    streamSpeedSelect: byId('stream-speed-select'),
    streamSubtitleOverlay: byId('stream-subtitle-overlay'),
    streamNextUp: byId('stream-next-up'),
    streamNextButton: byId('stream-next-button'),
    streamDownloadSub: byId('stream-download-sub'),
    streamPipButton: byId('stream-pip-button'),
    playerFiles: byId('player-files'),
    closeToTray: byId('close-to-tray'),
    maxDownloads: byId('max-downloads'),
    downloadLimit: byId('download-limit'),
    autoMatchLocal: byId('auto-match-local'),
    hardwareTranscode: byId('hardware-transcode'),
    matchAllLibrary: byId('match-all-library'),
    subtitleLanguage: byId('subtitle-language'),
    subtitleSize: byId('subtitle-size'),
    subtitleBackground: byId('subtitle-background'),
    rememberVolume: byId('remember-volume'),
    torrentList: byId('torrent-list'),
    libraryToolbar: byId('library-toolbar'),
    librarySearch: byId('library-search'),
    libraryFilter: byId('library-filter'),
    librarySort: byId('library-sort'),
    libraryBody: byId('library-body'),
    localVideo: byId('local-video'),
    localRemaining: byId('local-remaining'),
    localAudioGroup: byId('local-audio-group'),
    localAudioSelect: byId('local-audio-select'),
    localSubtitleSelect: byId('local-subtitle-select'),
    localSubtitleSave: byId('local-subtitle-save'),
    localSubtitleTranslate: byId('local-subtitle-translate'),
    localSubtitleExport: byId('local-subtitle-export'),
    localSpeedSelect: byId('local-speed-select'),
    localPipButton: byId('local-pip-button'),
    localPipLabel: byId('local-pip-label'),
    localSubtitleOverlay: byId('local-subtitle-overlay'),
    localNextUp: byId('local-next-up'),
    localLoader: byId('local-loader'),
    localSpinner: byId('local-spinner'),
    localLoaderTitle: byId('local-loader-title'),
    localLoaderSub: byId('local-loader-sub'),
    watchTitle: byId('watch-title'),
    watchMeta: byId('watch-meta'),
    watchNextButton: byId('watch-next-button'),
    toastStack: byId('toast-stack'),
    dropOverlay: byId('drop-overlay'),
    modalRoot: byId('modal-root'),
    discoverForm: byId('discover-form'),
    discoverInput: byId('discover-input'),
    discoverMedia: byId('discover-media'),
    discoverTabs: byId('discover-tabs'),
    discoverSaved: byId('discover-saved'),
    discoverGenres: byId('discover-genres'),
    discoverStatus: byId('discover-status'),
    discoverGrid: byId('discover-grid'),
    discoverMore: byId('discover-more'),
    discoverDetail: byId('discover-detail'),
    settingsBody: byId('settings-body'),
    boot: byId('boot')
  }

  // ------------------------------------------------------------- primitives

  function emptySubtitleState () {
    return {
      target: null,
      tracks: [],
      activeId: null,
      loading: false,
      error: null,
      online: [],
      onlineLoading: false,
      onlineError: null,
      onlineDefaultId: null,
      onlineLabel: '',
      onlineGeneration: 0,
      hint: '',
      onlineHints: {},
      activeVtt: null,
      activeLabel: '',
      activeLanguage: null,
      cues: [],
      nativeText: '',
      rafId: null,
      userChosen: false,
      autoTried: false,
      translate: false,
      translationRequested: new Set(),
      translationInFlight: false,
      translationFailedAt: 0,
      translationErrorShown: false,
      translationGeneration: 0
    }
  }

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

  function esc (value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char])
  }

  function icon (name, extraClass = '') {
    return `<svg class="icon${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`
  }

  function extOf (name) {
    const match = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''))
    return match ? match[1].toUpperCase() : ''
  }

  function clamp01 (value) {
    if (!Number.isFinite(value)) return 0
    return Math.min(1, Math.max(0, value))
  }

  function formatBytes (bytes) {
    const value = Number(bytes)
    if (!Number.isFinite(value) || value <= 0) return '0 B'
    if (value < 1024) return `${Math.round(value)} B`
    const units = ['KB', 'MB', 'GB', 'TB']
    let amount = value
    let unit = -1
    do {
      amount /= 1024
      unit += 1
    } while (amount >= 1024 && unit < units.length - 1)
    const digits = amount >= 100 ? 0 : amount >= 10 ? 1 : 2
    return `${amount.toFixed(digits)} ${units[unit]}`
  }

  function formatSpeed (bytesPerSecond) {
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 B/s'
    return `${formatBytes(bytesPerSecond)}/s`
  }

  function formatBitrate (bitsPerSecond) {
    const value = Number(bitsPerSecond)
    if (!Number.isFinite(value) || value <= 0) return '—'
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)} Mbps`
    return `${Math.round(value / 1000)} kbps`
  }

  function formatEta (ms) {
    if (!Number.isFinite(ms) || ms < 0) return '—'
    const totalSeconds = Math.max(1, Math.ceil(ms / 1000))
    if (totalSeconds < 60) return `${totalSeconds}s`
    const minutes = Math.floor(totalSeconds / 60)
    if (minutes < 60) return `${minutes}m ${totalSeconds % 60}s`
    const hours = Math.floor(minutes / 60)
    return `${hours}h ${minutes % 60}m`
  }

  function formatDuration (seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return ''
    const total = Math.round(seconds)
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = total % 60
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    return `${m}:${String(s).padStart(2, '0')}`
  }

  function formatDate (iso) {
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return ''
    const now = new Date()
    if (date.toDateString() === now.toDateString()) return 'Today'
    const options = { month: 'short', day: 'numeric' }
    if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric'
    return date.toLocaleDateString(undefined, options)
  }

  function hueOf (value) {
    let hash = 0
    const text = String(value ?? '')
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0
    }
    return hash % 360
  }

  function plural (count, singular, pluralForm = `${singular}s`) {
    return `${count} ${count === 1 ? singular : pluralForm}`
  }

  function peerCountMarkup (torrent) {
    return `<span data-peer-hash="${esc(torrent.infoHash)}">${esc(plural(torrent.peers || 0, 'peer'))}</span>`
  }

  function updateLivePeerCounts (snapshot) {
    if (!Array.isArray(snapshot.torrents)) return
    const torrents = new Map(snapshot.torrents.map((torrent) => [torrent.infoHash, torrent]))
    for (const label of document.querySelectorAll('[data-peer-hash]')) {
      const torrent = torrents.get(label.dataset.peerHash)
      if (!torrent) continue
      const text = plural(torrent.peers || 0, 'peer')
      if (label.textContent !== text) label.textContent = text
    }
    if (state.pendingStream && state.view === 'player' && state.streamLoaderMode === 'loading') {
      const torrent = torrents.get(state.pendingStream.infoHash)
      els.streamLoaderSub.textContent = torrent?.peers
        ? `Connected to ${plural(torrent.peers, 'peer')}. Checking the video format.`
        : 'Waiting for peers and checking the video format.'
    }
  }

  function findEntry (id) {
    return state.snapshot?.library.find((entry) => entry.id === id) || null
  }

  function findTorrent (hash) {
    return state.snapshot?.torrents.find((torrent) => torrent.infoHash === hash) || null
  }

  function torrentFilesFor (torrent) {
    if (!torrent) return []
    const full = state.fullTorrentFiles.get(torrent.infoHash)
    if (!full) return torrent.files || []
    if (Number.isFinite(torrent.filesTotal) && full.filesTotal !== torrent.filesTotal) return torrent.files || []
    const snapshotFiles = torrent.files || []
    if (snapshotFiles.length >= full.files.length) return snapshotFiles
    const byIndex = new Map(snapshotFiles.map((file) => [file.index, file]))
    return full.files.map((file) => byIndex.get(file.index) || file)
  }

  async function loadTorrentFiles (hash) {
    const torrent = findTorrent(hash)
    if (!torrent || !torrent.filesTruncated) return torrentFilesFor(torrent)
    if (state.fullTorrentFiles.has(hash)) return torrentFilesFor(torrent)
    const key = `files:${hash}`
    if (state.pending.has(key)) return torrentFilesFor(torrent)
    state.pending.add(key)
    try {
      const result = await invoke('torrentFiles', hash)
      if (Array.isArray(result?.files)) {
        state.fullTorrentFiles.set(hash, {
          files: result.files,
          filesTotal: Number.isFinite(result.filesTotal) ? result.filesTotal : result.files.length
        })
        state.fileOrder.delete(hash)
      }
    } catch (error) {
      showToast(error.message, 'error')
    } finally {
      state.pending.delete(key)
    }
    return torrentFilesFor(findTorrent(hash) || torrent)
  }

  // ------------------------------------------------------- playback progress

  function resumeTimeFor (position, duration) {
    const pos = Number(position)
    const dur = Number(duration)
    if (!Number.isFinite(pos) || pos < RESUME_MIN_SECONDS) return 0
    if (Number.isFinite(dur) && dur > 0) {
      const margin = Math.min(RESUME_END_MARGIN, dur * 0.05)
      if (pos >= dur - margin) return 0
      return Math.min(pos, Math.max(0, dur - 0.5))
    }
    return pos
  }

  function playbackVideo (key) {
    return key === 'stream' ? els.streamVideo : els.localVideo
  }

  function streamPlaybackTarget () {
    const stream = state.activeStream
    if (!stream) return null
    if (stream.local && stream.entryId) return { kind: 'library', id: stream.entryId }
    if (stream.infoHash && Number.isInteger(stream.fileIndex)) {
      return { kind: 'torrent', infoHash: stream.infoHash, fileIndex: stream.fileIndex }
    }
    return null
  }

  function localPlaybackTarget () {
    return state.localPlayback?.id ? { kind: 'library', id: state.localPlayback.id } : null
  }

  function playbackTarget (key) {
    return key === 'stream' ? streamPlaybackTarget() : localPlaybackTarget()
  }

  function androidPlayerAvailable () {
    return Boolean(api?.platform === 'android' && api?.androidPlayer?.available)
  }

  function androidPlayerActive (key = null) {
    const player = state.androidPlayer
    return Boolean(player.active && (!key || player.key === key))
  }

  function playbackPosition (key) {
    if (androidPlayerActive(key)) return Math.max(0, state.androidPlayer.position || 0)
    const video = playbackVideo(key)
    return Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0
  }

  function playbackIsPlaying (key) {
    if (androidPlayerActive(key)) return !state.androidPlayer.paused && !state.androidPlayer.ended
    const video = playbackVideo(key)
    return !video.paused && !video.ended
  }

  function androidPlayerRectFor (video) {
    const rect = video.getBoundingClientRect()
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
      dpr: window.devicePixelRatio || 1
    }
  }

  function syncAndroidPlayerRect () {
    if (!androidPlayerAvailable() || !state.androidPlayer.active) return
    const video = state.androidPlayer.key === 'local' ? els.localVideo : els.streamVideo
    const rect = androidPlayerRectFor(video)
    if (rect.width <= 0 || rect.height <= 0) return
    api.androidPlayer.setRect(rect.x, rect.y, rect.width, rect.height, rect.dpr).catch(() => {})
  }

  let androidRectFrame = null
  let androidRectTimer = null

  function scheduleAndroidPlayerRect () {
    if (androidRectFrame == null) {
      androidRectFrame = requestAnimationFrame(() => {
        androidRectFrame = null
        syncAndroidPlayerRect()
      })
    }
    clearTimeout(androidRectTimer)
    androidRectTimer = setTimeout(syncAndroidPlayerRect, 150)
  }

  function androidPlayerLoad (key, stream, { startTime = 0, autoplay = true } = {}) {
    if (!androidPlayerAvailable()) return false
    const video = key === 'local' ? els.localVideo : els.streamVideo
    video.classList.add('native-player-hidden')
    const rect = androidPlayerRectFor(video)
    const speed = playbackRate()
    state.androidPlayer = {
      ...state.androidPlayer,
      active: true,
      key,
      position: startTime,
      duration: Number.isFinite(stream.duration) && stream.duration > 0 ? stream.duration : 0,
      paused: !autoplay,
      ended: false,
      speed,
      audioTracks: [],
      subtitleTracks: [],
      selectedAudio: 0,
      selectedSubtitle: -1
    }
    api.androidPlayer.load({
      url: stream.url,
      key,
      startPosition: startTime,
      autoplay,
      speed,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      dpr: rect.dpr
    }).then((result) => {
      if (result?.ok) return
      if (state.androidPlayer.key !== key) return
      state.androidPlayer.active = false
      state.androidPlayer.key = null
      state.androidPlayer.paused = true
      video.classList.remove('native-player-hidden')
      const message = result?.error || 'The native player could not start.'
      if (key === 'stream') setStreamLoader('error', 'Playback failed', message)
      else setLocalLoader('error', 'Playback failed', message)
    }).catch((error) => {
      if (state.androidPlayer.key !== key) return
      state.androidPlayer.active = false
      state.androidPlayer.key = null
      state.androidPlayer.paused = true
      video.classList.remove('native-player-hidden')
      const message = error?.message || 'The native player could not start.'
      if (key === 'stream') setStreamLoader('error', 'Playback failed', message)
      else setLocalLoader('error', 'Playback failed', message)
    })
    api.androidPlayer.setSubtitleText('').catch(() => {})
    api.androidPlayer.setSubtitleStyle(subtitleSize(), subtitleBackground(), subtitlePosition(key)).catch(() => {})
    scheduleAndroidPlayerRect()
    return true
  }

  function androidPlayerStop (key = null) {
    if (!androidPlayerAvailable()) return
    if (key && state.androidPlayer.key !== key) return
    if (!state.androidPlayer.active) return
    api.androidPlayer.stop().catch(() => {})
    state.androidPlayer.active = false
    state.androidPlayer.key = null
    state.androidPlayer.paused = true
    state.androidPlayer.ended = false
    els.streamVideo.classList.remove('native-player-hidden')
    els.localVideo.classList.remove('native-player-hidden')
  }

  function renderAndroidTracks (key) {
    const player = state.androidPlayer
    const tracks = player.audioTracks.map((track) => ({
      ordinal: track.index,
      label: track.label || `Audio ${track.index + 1}`
    }))
    if (key === 'stream') {
      if (state.activeStream) {
        state.activeStream.audios = tracks
        state.activeStream.audioIndex = player.selectedAudio
      }
      renderAudioTracks()
    } else if (key === 'local') {
      if (state.localPlayback) {
        state.localPlayback.audios = tracks
        state.localPlayback.audioIndex = player.selectedAudio
      }
      renderLocalAudioTracks()
    }
    renderSubtitleBar(key)
  }

  function updateAndroidRemaining (key) {
    if (key !== 'local') return
    const duration = state.androidPlayer.duration
    const position = state.androidPlayer.position
    if (!Number.isFinite(duration) || duration <= 0) {
      els.localRemaining.textContent = 'Time remaining unavailable'
      return
    }
    const seconds = Math.max(0, Math.ceil(duration - position))
    els.localRemaining.textContent = `${seconds ? formatDuration(seconds) : '0:00'} remaining`
  }

  function handleAndroidPlayerEvent (event) {
    if (!event || typeof event !== 'object') return
    const player = state.androidPlayer
    if (!player.active) return
    const key = player.key
    if (!key) return
    const type = event.type
    if (type === 'ready') {
      if (Number.isFinite(event.durationMs) && event.durationMs > 0) {
        player.duration = event.durationMs / 1000
        if (key === 'local' && state.localPlayback) {
          state.localPlayback.duration = player.duration
          updateWatchMeta(findEntry(state.localPlayback.id))
        }
      }
    } else if (type === 'playing') {
      player.paused = false
      player.ended = false
      if (Number.isFinite(event.positionMs)) player.position = Math.max(0, event.positionMs / 1000)
      if (Number.isFinite(event.durationMs) && event.durationMs > 0) player.duration = event.durationMs / 1000
      state.playbackProgress[key].started = true
      clearNextUp(key)
      if (key === 'stream') setStreamLoader('hidden')
      else setLocalLoader('hidden')
    } else if (type === 'paused') {
      player.paused = true
      if (Number.isFinite(event.positionMs)) player.position = Math.max(0, event.positionMs / 1000)
      if (Number.isFinite(event.durationMs) && event.durationMs > 0) player.duration = event.durationMs / 1000
      savePlaybackProgress(key, { force: true })
    } else if (type === 'buffering') {
      if (key === 'stream') setStreamLoader('hidden')
      else setLocalLoader('hidden')
    } else if (type === 'time') {
      if (Number.isFinite(event.positionMs)) player.position = Math.max(0, event.positionMs / 1000)
      if (Number.isFinite(event.durationMs) && event.durationMs > 0) {
        player.duration = event.durationMs / 1000
        if (key === 'local' && state.localPlayback) {
          state.localPlayback.duration = player.duration
          updateWatchMeta(findEntry(state.localPlayback.id))
        }
      }
      savePlaybackProgress(key)
    } else if (type === 'ended') {
      player.ended = true
      player.paused = true
      if (Number.isFinite(event.positionMs)) player.position = Math.max(0, event.positionMs / 1000)
      clearPlaybackProgress(key)
      handleEnded(key)
    } else if (type === 'error') {
      player.paused = true
      const message = event.message || 'Playback failed.'
      if (key === 'stream') setStreamLoader('error', 'Playback failed', message)
      else setLocalLoader('error', 'Playback failed', message)
    } else if (type === 'tracks') {
      player.audioTracks = Array.isArray(event.audioTracks) ? event.audioTracks : []
      player.subtitleTracks = Array.isArray(event.subtitleTracks) ? event.subtitleTracks : []
      player.selectedAudio = Number.isInteger(event.selectedAudio) ? event.selectedAudio : 0
      player.selectedSubtitle = Number.isInteger(event.selectedSubtitle) ? event.selectedSubtitle : -1
      const entry = state.subtitles[key]
      if (entry) {
        if (player.selectedSubtitle >= 0) entry.activeId = `native:${player.selectedSubtitle}`
        else if (entry.activeId?.startsWith('native:')) entry.activeId = null
      }
      renderAndroidTracks(key)
    } else if (type === 'fullscreen') {
      document.body.classList.toggle('is-player-fullscreen', Boolean(event.fullscreen))
      scheduleAndroidPlayerRect()
    }
    if (key === 'local' && ['ready', 'playing', 'paused', 'time', 'ended'].includes(type)) {
      updateAndroidRemaining(key)
    }
    if (['ready', 'playing', 'paused', 'time', 'ended'].includes(type)) {
      syncAndroidSubtitle(key)
    }
  }

  function playbackDuration (key) {
    if (androidPlayerActive(key) && Number.isFinite(state.androidPlayer.duration) && state.androidPlayer.duration > 0) {
      return state.androidPlayer.duration
    }
    const video = playbackVideo(key)
    if (Number.isFinite(video.duration) && video.duration > 0) return video.duration
    if (key === 'stream') {
      const stream = state.activeStream
      if (Number.isFinite(stream?.duration) && stream.duration > 0) return stream.duration
    } else if (Number.isFinite(state.localPlayback?.duration) && state.localPlayback.duration > 0) {
      return state.localPlayback.duration
    }
    return 0
  }

  function resetProgressTracking (key) {
    const tracker = state.playbackProgress[key]
    tracker.started = false
    tracker.lastSentAt = 0
    tracker.lastPosition = 0
  }

  function savePlaybackProgress (key, { force = false } = {}) {
    const tracker = state.playbackProgress[key]
    if (!tracker.started) return
    const target = playbackTarget(key)
    if (!target) return
    const position = playbackPosition(key)
    const duration = playbackDuration(key)
    const now = Date.now()
    if (!force && now - tracker.lastSentAt < PROGRESS_SAVE_INTERVAL) return
    if (!force && position < 1) return
    if (force && position < 1 && tracker.lastPosition < 1) return
    tracker.lastPosition = position
    tracker.lastSentAt = now
    invoke('setPlaybackProgress', target, position, duration, force).catch(() => {})
  }

  function clearPlaybackProgress (key) {
    const tracker = state.playbackProgress[key]
    const target = playbackTarget(key)
    tracker.started = false
    tracker.lastPosition = 0
    tracker.lastSentAt = Date.now()
    if (!target) return
    invoke('setPlaybackProgress', target, 0, playbackDuration(key), true).catch(() => {})
  }

  function continueWatchingEntries (library) {
    return library
      .map((entry) => {
        if (!entry.canPlay || !entry.url) return null
        const resume = resumeTimeFor(entry.progress, entry.duration)
        return resume > 0 ? { entry, resume } : null
      })
      .filter(Boolean)
      .sort((a, b) => new Date(b.entry.lastPlayedAt || b.entry.addedAt).getTime() - new Date(a.entry.lastPlayedAt || a.entry.addedAt).getTime())
  }

  // ------------------------------------------------------------ next episode

  function episodeTag (entry) {
    const episode = parseEntryEpisode(entry)
    return episode
      ? `S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')}`
      : ''
  }

  function parseEpisodeFromName (name) {
    const text = String(name || '')
    const sxe = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?=[^a-z0-9]|$)/i.exec(text)
    if (sxe) return { season: Number(sxe[1]), episode: Number(sxe[2]) }
    const x = /(?:^|[^0-9])(\d{1,2})x(\d{1,2})(?=[^0-9]|$)/i.exec(text)
    if (x) return { season: Number(x[1]), episode: Number(x[2]) }
    const dash = /(?:^|[\s._-])-\s*(\d{1,3})(?:\D|$)/.exec(text.replace(/\.[a-z0-9]{2,5}$/i, ''))
    return dash ? { season: 1, episode: Number(dash[1]) } : null
  }

  function nextLibraryEpisode (entryId) {
    const library = state.snapshot?.library || []
    for (const group of groupLibrary(library)) {
      if (!group.isSeries) continue
      const index = group.entries.findIndex((item) => item.id === entryId)
      if (index < 0) continue
      return group.entries.slice(index + 1).find((item) => item.canPlay && item.url) || null
    }
    return null
  }

  function nextStreamFile () {
    const stream = state.activeStream
    if (!stream || stream.local) return null
    const torrent = findTorrent(stream.infoHash)
    if (!torrent) return null
    const files = torrentFilesFor(torrent)
      .filter((file) => file.canStream)
      .sort((a, b) => FILE_NAME_COLLATOR.compare(a.name, b.name))
    const index = files.findIndex((file) => file.index === stream.fileIndex)
    if (index < 0) return null
    return files[index + 1] || null
  }

  function nextLibraryEpisodeForStream () {
    const stream = state.activeStream
    if (!stream) return null
    if (stream.local && stream.entryId) return nextLibraryEpisode(stream.entryId)
    const torrent = findTorrent(stream.infoHash)
    const entity = torrent?.entity
    if (!entity || entity.type !== 'series') return null
    const current = parseEpisodeFromName(stream.fileName)
    if (!current) return null
    const candidates = (state.snapshot?.library || [])
      .filter((entry) => entry.entityId === entity.id && entry.canPlay && entry.url)
      .map((entry) => ({ entry, episode: parseEntryEpisode(entry) }))
      .filter((item) => item.episode && (item.episode.season > current.season || (item.episode.season === current.season && item.episode.episode > current.episode)))
      .sort((a, b) => a.episode.season - b.episode.season || a.episode.episode - b.episode.episode)
    return candidates[0]?.entry || null
  }

  function libraryNextUp (entry) {
    const meta = [episodeTag(entry), formatBytes(entry.size)].filter(Boolean).join(' · ')
    return { kind: 'library', id: entry.id, title: entry.title || entry.fileName, meta }
  }

  function nextUpDescriptor (key) {
    if (key === 'local') {
      const entry = state.localPlayback?.id ? nextLibraryEpisode(state.localPlayback.id) : null
      return entry ? libraryNextUp(entry) : null
    }
    const stream = state.activeStream
    if (!stream) return null
    if (stream.local && stream.entryId) {
      const entry = nextLibraryEpisode(stream.entryId)
      return entry ? libraryNextUp(entry) : null
    }
    const file = nextStreamFile()
    if (file) {
      return {
        kind: 'torrent',
        infoHash: stream.infoHash,
        fileIndex: file.index,
        title: file.name,
        meta: formatBytes(file.length)
      }
    }
    const entry = nextLibraryEpisodeForStream()
    return entry ? libraryNextUp(entry) : null
  }

  function nextUpOverlay (key) {
    return key === 'stream' ? els.streamNextUp : els.localNextUp
  }

  function clearNextUp (key) {
    const next = state.nextUp[key]
    if (!next) return
    if (next.timer) clearInterval(next.timer)
    next.timer = null
    next.target = null
    next.remaining = 0
    const overlay = nextUpOverlay(key)
    if (overlay) {
      overlay.classList.add('hidden')
      overlay.innerHTML = ''
    }
  }

  function renderNextUpOverlay (key) {
    const next = state.nextUp[key]
    const overlay = nextUpOverlay(key)
    if (!overlay) return
    if (!next.target) {
      overlay.classList.add('hidden')
      overlay.innerHTML = ''
      return
    }
    const target = next.target
    overlay.classList.remove('hidden')
    overlay.innerHTML = `
      <div class="next-up-card">
        <span class="eyebrow">Up next</span>
        <strong class="next-up-title">${esc(target.title)}</strong>
        <span class="next-up-meta">${esc(target.meta || '')}</span>
        <span class="next-up-countdown" data-next-countdown>Playing in ${next.remaining}s…</span>
        <div class="next-up-actions">
          <button class="btn btn-primary btn-sm" type="button" data-action="play-next" data-key="${key}">${icon('play')}Play next</button>
          <button class="btn btn-quiet btn-sm" type="button" data-action="cancel-next" data-key="${key}">Cancel</button>
        </div>
      </div>`
  }

  function updateNextUpCountdown (key) {
    const next = state.nextUp[key]
    const overlay = nextUpOverlay(key)
    const node = overlay?.querySelector('[data-next-countdown]')
    if (node) node.textContent = next.remaining > 0 ? `Playing in ${next.remaining}s…` : 'Starting next episode…'
  }

  function scheduleNextUp (key, target) {
    clearNextUp(key)
    if (!target) return
    const next = state.nextUp[key]
    next.target = target
    next.remaining = NEXT_UP_DELAY_SECONDS
    renderNextUpOverlay(key)
    next.timer = setInterval(() => {
      const current = state.nextUp[key]
      if (!current.target) return
      current.remaining -= 1
      if (current.remaining <= 0) {
        if (current.timer) clearInterval(current.timer)
        current.timer = null
        playNextUp(key)
        return
      }
      updateNextUpCountdown(key)
    }, 1000)
  }

  function playNextUp (key) {
    const target = state.nextUp[key]?.target
    clearNextUp(key)
    if (!target) return
    if (target.kind === 'library') {
      playLocal(target.id)
    } else if (target.kind === 'torrent') {
      startStream(target.infoHash, target.fileIndex).catch((error) => {
        showToast(error?.message || 'Could not play the next episode.', 'error')
      })
    }
  }

  function handleEnded (key) {
    const target = nextUpDescriptor(key)
    if (!target) return
    scheduleNextUp(key, target)
  }

  // ------------------------------------------------------------- backend calls

  async function invoke (method, ...args) {
    if (!api) throw new Error('Streami could not connect to its engine.')
    const result = await api[method](...args)
    if (!result || result.ok !== true) {
      throw new Error(result?.error || 'Something went wrong.')
    }
    return result.data
  }

  async function refreshState () {
    const snapshot = await invoke('getState')
    applySnapshot(snapshot)
  }

  // ------------------------------------------------------------------ toasts

  function showToast (message, kind = 'info') {
    if (!message) return
    const iconName = kind === 'success' ? 'check-circle' : kind === 'error' ? 'alert' : 'info'
    const node = document.createElement('div')
    node.className = `toast toast-${kind}`
    node.setAttribute('role', kind === 'error' ? 'alert' : 'status')
    node.innerHTML = `${icon(iconName)}<span>${esc(message)}</span><button class="toast-x" type="button" aria-label="Dismiss notification">${icon('x')}</button>`

    let removed = false
    const remove = () => {
      if (removed) return
      removed = true
      node.classList.add('is-leaving')
      setTimeout(() => node.remove(), 220)
    }

    node.querySelector('.toast-x').addEventListener('click', remove)
    els.toastStack.appendChild(node)
    while (els.toastStack.children.length > 4) {
      els.toastStack.firstElementChild.remove()
    }
    setTimeout(remove, kind === 'error' ? 6500 : 4200)
  }

  // ------------------------------------------------------------------- modal

  function openModal ({ title, message, confirmLabel, cancelLabel = 'Keep it', danger = true, onConfirm }) {
    state.modal = { title, confirmLabel, onConfirm, busy: false }
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" aria-describedby="modal-message">
          <div class="modal-icon">${icon(danger ? 'trash' : 'info')}</div>
          <h2 id="modal-title">${esc(title)}</h2>
          <p id="modal-message">${esc(message)}</p>
          <div class="modal-actions">
            <button class="btn btn-secondary" type="button" data-action="modal-cancel">${esc(cancelLabel)}</button>
            <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-action="modal-confirm">${esc(confirmLabel)}</button>
          </div>
        </div>
      </div>`
    requestAnimationFrame(() => {
      els.modalRoot.querySelector('[data-action="modal-confirm"]')?.focus()
    })
  }

  function closeModal () {
    state.modal = null
    state.metadataMatch = null
    state.subtitleSearch = null
    state.torrentDetails = null
    state.mediaInfo = null
    els.modalRoot.innerHTML = ''
  }

  async function submitModal () {
    const modal = state.modal
    if (!modal || modal.busy) return
    const confirmButton = els.modalRoot.querySelector('[data-action="modal-confirm"]')
    const cancelButton = els.modalRoot.querySelector('[data-action="modal-cancel"]')
    modal.busy = true
    if (confirmButton) {
      confirmButton.disabled = true
      confirmButton.innerHTML = '<span class="spinner spinner-xs" aria-hidden="true"></span>Working…'
    }
    if (cancelButton) cancelButton.disabled = true
    try {
      await modal.onConfirm()
      closeModal()
    } catch (error) {
      modal.busy = false
      if (confirmButton?.isConnected) {
        confirmButton.disabled = false
        confirmButton.textContent = modal.confirmLabel
      }
      if (cancelButton?.isConnected) cancelButton.disabled = false
      showToast(error?.message || 'Something went wrong.', 'error')
    }
  }

  async function copyText (text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch {}
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const copied = document.execCommand('copy')
      area.remove()
      return copied
    } catch {
      return false
    }
  }

  function torrentMagnet (torrent) {
    const params = [`xt=urn:btih:${torrent.infoHash}`, `dn=${encodeURIComponent(torrent.name || '')}`]
    for (const tracker of Array.isArray(torrent.trackers) ? torrent.trackers : []) {
      if (tracker) params.push(`tr=${encodeURIComponent(tracker)}`)
    }
    return `magnet:?${params.join('&')}`
  }

  function torrentDetailsButton (torrent) {
    return `<button class="icon-btn" type="button" data-action="open-torrent-details" data-hash="${esc(torrent.infoHash)}" title="Torrent details" aria-label="Torrent details for ${esc(torrent.name || 'torrent')}">${icon('info')}</button>`
  }

  function infoRow (label, value, mono = false) {
    return `<div class="info-row"><span class="info-label">${esc(label)}</span><span class="info-value${mono ? ' is-mono' : ''}">${esc(value)}</span></div>`
  }

  function renderTorrentDetailsModal () {
    const details = state.torrentDetails
    if (!details) return
    const torrent = findTorrent(details.hash)
    if (!torrent) {
      closeModal()
      return
    }
    const download = torrent.download
    let status = 'Ready'
    if (torrent.status === 'error') status = 'Error'
    else if (!torrent.ready) status = 'Loading'
    else if (download?.status === 'paused') status = 'Paused'
    else if (download?.status === 'queued') status = 'Queued'
    else if (download?.status === 'error') status = 'Error'
    else if (download?.status === 'downloading') status = 'Downloading'
    const downloaded = Number(torrent.downloadedBytes) || 0
    const uploaded = Number(torrent.uploadedBytes) || 0
    const ratio = downloaded > 0 ? (uploaded / downloaded).toFixed(2) : uploaded > 0 ? '∞' : '0.00'
    const peers = Number(torrent.peers) || 0
    const seeders = Number(torrent.seeders) || 0
    const rows = [
      ['Name', torrent.name || 'Loading torrent…'],
      ['Info hash', torrent.infoHash],
      ['Status', status],
      ['Size', formatBytes(torrent.totalLength)],
      ['Files', String(Number.isFinite(torrent.filesTotal) ? torrent.filesTotal : (torrent.files?.length || 0))],
      ['Progress', download ? `${Math.round(clamp01(download.progress) * 100)}%` : '—'],
      ['Peers', `${peers} live · ${seeders} seeders`],
      ['Download speed', formatSpeed(torrent.speed || 0)],
      ['Upload speed', formatSpeed(torrent.uploadSpeed || 0)],
      ['Downloaded', formatBytes(downloaded)],
      ['Uploaded', formatBytes(uploaded)],
      ['Ratio', ratio],
      ['ETA', download?.etaMs != null ? formatEta(download.etaMs) : '—'],
      ['Folder', torrent.outputFolder || '—']
    ]
    const rowsMarkup = rows.map(([label, value]) => infoRow(label, value, label === 'Info hash' || label === 'Folder')).join('')
    const trackers = Array.isArray(torrent.trackers) ? torrent.trackers : []
    const trackersMarkup = trackers.length
      ? `<div class="info-section">
          <div class="info-section-head"><span>Trackers</span><span>${trackers.length}</span></div>
          <div class="info-trackers">${trackers.map((tracker) => `<span class="info-tracker">${esc(tracker)}</span>`).join('')}</div>
        </div>`
      : ''
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal torrent-details-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('info')}</div>
          <h2 id="modal-title">Torrent details</h2>
          <div class="info-list">${rowsMarkup}</div>
          ${trackersMarkup}
          <div class="modal-actions">
            <button class="btn btn-secondary" type="button" data-action="copy-torrent-magnet" data-hash="${esc(torrent.infoHash)}">${icon('link')}Copy magnet</button>
            <button class="btn btn-secondary" type="button" data-action="open-torrent-folder" data-hash="${esc(torrent.infoHash)}">${icon('folder')}Open folder</button>
            <button class="btn btn-primary" type="button" data-action="modal-cancel">Close</button>
          </div>
        </div>
      </div>`
  }

  function openTorrentDetailsModal (hash) {
    const torrent = findTorrent(hash)
    if (!torrent) {
      showToast('This torrent is no longer active.', 'error')
      return
    }
    state.torrentDetails = { hash }
    state.modal = { title: 'Torrent details', busy: false, onConfirm: async () => {} }
    renderTorrentDetailsModal()
  }

  function mediaInfoRows (target) {
    if (target === 'local') {
      const entry = state.localPlayback ? findEntry(state.localPlayback.id) : null
      if (!entry) return null
      const info = state.localPlayback?.mediaInfo || {}
      const audios = Array.isArray(info.audios) ? info.audios : []
      const audioIndex = Number.isInteger(state.localPlayback?.audioIndex)
        ? state.localPlayback.audioIndex
        : Number.isInteger(info.audioIndex) ? info.audioIndex : 0
      const currentAudio = audios[audioIndex]
      const transcode = Boolean(info.transcode) || audioIndex > 0
      const videoTranscode = Boolean(info.videoTranscode)
      return {
        title: entry.title || entry.fileName,
        rows: [
          ['File', entry.fileName || '—'],
          ['Path', entry.localPath || entry.relativePath || '—'],
          ['Size', formatBytes(entry.size)],
          ['Duration', formatDuration(info.duration || entry.duration) || '—'],
          ['Video codec', info.videoCodec || 'Unknown'],
          ['Resolution', info.videoWidth && info.videoHeight ? `${info.videoWidth}×${info.videoHeight}` : '—'],
          ['Video bitrate', formatBitrate(info.videoBitrate)],
          ['Audio codec', info.audioCodec || 'Unknown'],
          ['Audio bitrate', formatBitrate(info.audioBitrate)],
          ['Audio tracks', audios.length ? `${audios.length}${currentAudio ? ` · ${currentAudio.label}` : ''}` : '—'],
          ['Playback', transcode ? (videoTranscode ? 'Transcoding video + audio' : 'Transcoding audio') : 'Direct play'],
          ['Source', entry.source === 'local' ? 'Local file' : 'Library download']
        ]
      }
    }
    const stream = state.activeStream
    if (!stream) return null
    const audios = Array.isArray(stream.audios) ? stream.audios : []
    const audioIndex = Number.isInteger(stream.audioIndex) ? stream.audioIndex : 0
    const currentAudio = audios[audioIndex]
    return {
      title: stream.title || stream.fileName || 'Stream',
      rows: [
        ['File', stream.fileName || '—'],
        ['Size', formatBytes(stream.size)],
        ['Duration', formatDuration(stream.duration) || '—'],
        ['Video codec', stream.videoCodec || 'Unknown'],
        ['Resolution', stream.videoWidth && stream.videoHeight ? `${stream.videoWidth}×${stream.videoHeight}` : '—'],
        ['Video bitrate', formatBitrate(stream.videoBitrate)],
        ['Audio codec', stream.audioCodec || 'Unknown'],
        ['Audio bitrate', formatBitrate(stream.audioBitrate)],
        ['Audio tracks', audios.length ? `${audios.length}${currentAudio ? ` · ${currentAudio.label}` : ''}` : '—'],
        ['Playback', stream.transcode ? (stream.videoTranscode ? 'Transcoding video + audio' : 'Transcoding audio') : 'Direct play'],
        ['Source', `Torrent ${String(stream.infoHash || '').slice(0, 12)}… · file #${Number(stream.fileIndex) || 0}`]
      ]
    }
  }

  function renderMediaInfoModal () {
    const info = state.mediaInfo
    if (!info) return
    const data = mediaInfoRows(info.target)
    if (!data) {
      closeModal()
      return
    }
    const rows = data.rows.map(([label, value]) => infoRow(label, value, label === 'Path' || label === 'File')).join('')
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal media-info-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('info')}</div>
          <h2 id="modal-title">Media info</h2>
          <p class="metadata-match-file">${esc(data.title)}</p>
          <div class="info-list">${rows}</div>
          <div class="modal-actions">
            <button class="btn btn-primary" type="button" data-action="modal-cancel">Close</button>
          </div>
        </div>
      </div>`
  }

  function openMediaInfoModal (target) {
    const normalized = target === 'local' ? 'local' : 'stream'
    if (!mediaInfoRows(normalized)) {
      showToast('No media is currently playing.', 'info')
      return
    }
    state.mediaInfo = { target: normalized }
    state.modal = { title: 'Media info', busy: false, onConfirm: async () => {} }
    renderMediaInfoModal()
  }

  // -------------------------------------------------------------- navigation

  function renderNav () {
    const snapshot = state.snapshot
    if (!snapshot) return

    const torrentCount = snapshot.torrents.length
    const libraryCount = snapshot.library.length

    setTextIfChanged(els.navTorrentCount, torrentCount > 99 ? '99+' : String(torrentCount))
    els.navTorrentCount.classList.toggle('hidden', torrentCount === 0)
    setTextIfChanged(els.navLibraryCount, libraryCount > 99 ? '99+' : String(libraryCount))
    els.navLibraryCount.classList.toggle('hidden', libraryCount === 0)

    const playerActive = state.view === 'player'
    const discoverActive = state.view === 'discover'
    const libraryActive = state.view === 'library' || state.view === 'watch'
    els.navPlayer.classList.toggle('hidden', !(state.activeStream || state.pendingStream))
    els.navPlayer.classList.toggle('is-active', playerActive)
    els.navPlayer.toggleAttribute('aria-current', playerActive)
    if (playerActive) els.navPlayer.setAttribute('aria-current', 'page')
    els.navDiscover.classList.toggle('is-active', discoverActive)
    els.navDiscover.toggleAttribute('aria-current', discoverActive)
    if (discoverActive) els.navDiscover.setAttribute('aria-current', 'page')
    els.navLibrary.classList.toggle('is-active', libraryActive)
    els.navLibrary.toggleAttribute('aria-current', libraryActive)
    if (libraryActive) els.navLibrary.setAttribute('aria-current', 'page')
    const settingsActive = state.view === 'settings'
    els.navSettings.classList.toggle('is-active', settingsActive)
    els.navSettings.toggleAttribute('aria-current', settingsActive)
    if (settingsActive) els.navSettings.setAttribute('aria-current', 'page')

    setTextIfChanged(els.downloadsPath, snapshot.app.downloadsDir)
    if (els.downloadsPath.title !== snapshot.app.downloadsDir) els.downloadsPath.title = snapshot.app.downloadsDir
  }

  function renderCurrentView () {
    if (!state.snapshot) return
    if (state.view === 'player') renderPlayerView()
    else if (state.view === 'discover') {
      renderBrowseTorrents()
      if (state.discover.dirty) renderDiscoverView()
    } else if (state.view === 'library') renderLibrary()
    else if (state.view === 'watch') renderWatchView()
    else if (state.view === 'settings') {
      if (state.settings.dirty) renderSettingsView()
    }
  }

  function setView (next, { back = false } = {}) {
    if (state.view === next) {
      renderCurrentView()
      return
    }

    const previous = state.view
    const stable = previous === 'discover' || previous === 'library' || previous === 'settings'
    if (!back && stable && state.viewHistory[state.viewHistory.length - 1] !== previous) {
      state.viewHistory.push(previous)
      if (state.viewHistory.length > 20) state.viewHistory.shift()
    }
    state.view = next

    if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)

    if (previous === 'player' && next !== 'player') {
      savePlaybackProgress('stream', { force: true })
      clearNextUp('stream')
      if (androidPlayerActive('stream')) {
        state.streamSwitch = { autoplay: false, startTime: playbackPosition('stream') }
        androidPlayerStop('stream')
        state.loadedStreamKey = null
      }
      if (document.pictureInPictureElement !== els.streamVideo) pauseVideo(els.streamVideo)
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    if (previous === 'watch' && next !== 'watch') {
      if (document.pictureInPictureElement !== els.localVideo) closeLocalPlayback({ release: true })
    }

    els.viewPlayer.classList.toggle('hidden', next !== 'player')
    els.viewDiscover.classList.toggle('hidden', next !== 'discover')
    els.viewLibrary.classList.toggle('hidden', next !== 'library')
    els.viewWatch.classList.toggle('hidden', next !== 'watch')
    els.viewSettings.classList.toggle('hidden', next !== 'settings')
    els.main.scrollTop = 0

    renderNav()
    renderCurrentView()

    if (next === 'discover') ensureDiscoverLoaded()
    if (next === 'settings') {
      loadCacheInfo()
      loadAppSettings()
      loadAddons()
    }

    if (next === 'player') {
      restartNowPillAnimation()
      els.playbackZone.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
  }

  function popViewHistory (fallback) {
    while (state.viewHistory.length) {
      const previous = state.viewHistory.pop()
      if (previous && previous !== state.view) return previous
    }
    return fallback
  }

  function handleAndroidBack () {
    if (state.modal) {
      if (!state.modal.busy) closeModal()
      return true
    }
    if (document.body.classList.contains('is-player-fullscreen')) {
      setFullscreen(false)
      return true
    }
    if (state.view === 'watch') {
      closeLocalPlayback({ release: true })
      setView(popViewHistory('library'), { back: true })
      return true
    }
    if (state.view === 'player') {
      closeActiveStream({ silent: true, skipRender: true })
      setView(popViewHistory('discover'), { back: true })
      return true
    }
    if (state.view === 'discover' && state.discover.selected) {
      closeDiscoverTitle()
      return true
    }
    const previous = popViewHistory(null)
    if (previous) {
      setView(previous, { back: true })
      return true
    }
    if (state.view === 'library' || state.view === 'settings') {
      setView('discover', { back: true })
      return true
    }
    return false
  }

  // Snapshots arrive every 1 s while a torrent is busy (4 s when idle).
  // Rendering is coalesced while media is playing so DOM rebuilds cannot
  // stutter it.
  const PLAYBACK_RENDER_INTERVAL = 1500

  function isPlaybackActive () {
    const streamPip = document.pictureInPictureElement === els.streamVideo
    const localPip = document.pictureInPictureElement === els.localVideo
    const streamPlaying = Boolean(
      state.activeStream &&
      (state.view === 'player' || streamPip) &&
      playbackIsPlaying('stream')
    )
    const localPlaying = Boolean(
      state.localPlayback &&
      (state.view === 'watch' || localPip) &&
      playbackIsPlaying('local')
    )
    return streamPlaying || localPlaying
  }

  function applySnapshot (snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return

    // Peer counts can change while playback delays the rest of the UI render.
    // Update these small labels immediately without rebuilding the player.
    updateLivePeerCounts(snapshot)

    const key = JSON.stringify(snapshot)
    if (key === state.snapshotKey) return

    if (isPlaybackActive()) {
      state.pendingSnapshot = { snapshot, key }
      if (!state.renderTimer) {
        state.renderTimer = setTimeout(() => {
          state.renderTimer = null
          const pending = state.pendingSnapshot
          state.pendingSnapshot = null
          if (pending) applySnapshotNow(pending.snapshot, pending.key)
        }, PLAYBACK_RENDER_INTERVAL)
      }
      return
    }

    clearTimeout(state.renderTimer)
    state.renderTimer = null
    state.pendingSnapshot = null
    applySnapshotNow(snapshot, key)
  }

  function applySnapshotNow (snapshot, key) {
    if (key === state.snapshotKey) return
    state.snapshotKey = key
    state.snapshot = snapshot
    const activeHashes = new Set(snapshot.torrents.map((torrent) => torrent.infoHash))
    for (const hash of state.fileOrder.keys()) {
      if (!activeHashes.has(hash)) state.fileOrder.delete(hash)
    }
    for (const hash of state.fileQueries.keys()) {
      if (!activeHashes.has(hash)) state.fileQueries.delete(hash)
    }
    for (const hash of state.fullTorrentFiles.keys()) {
      if (!activeHashes.has(hash)) state.fullTorrentFiles.delete(hash)
    }
    for (const hash of state.expanded) {
      if (!activeHashes.has(hash)) state.expanded.delete(hash)
    }

    reconcileStream(snapshot)
    reconcileLocal(snapshot)
    renderNav()
    renderCurrentView()
    if (state.torrentDetails) renderTorrentDetailsModal()

    if (state.activeStream && state.view === 'player') {
      // reconcileStream may have queued a source change for the player zone.
      renderPlaybackZone()
    }
  }

  // ---------------------------------------------------------- stream playback

  function setStreamLoader (mode, title = '', sub = '') {
    state.streamLoaderMode = mode
    const loader = els.streamLoader
    if (mode === 'hidden') {
      loader.classList.add('hidden')
      loader.classList.remove('is-error', 'is-compact')
      return
    }
    loader.classList.remove('hidden')
    loader.classList.toggle('is-error', mode === 'error')
    loader.classList.toggle('is-compact', mode === 'buffering')
    els.streamSpinner.classList.toggle('hidden', mode === 'error')
    els.streamRetry.classList.toggle('hidden', mode !== 'error')
    els.streamLoaderTitle.textContent = title || (mode === 'error' ? 'Playback failed' : 'Connecting to peers…')
    els.streamLoaderSub.textContent = sub || ''
  }

  function pauseVideo (video) {
    try {
      if (!video.paused) video.pause()
    } catch {}
  }

  async function setFullscreen (value) {
    try {
      if (androidPlayerAvailable()) {
        syncFullscreen(Boolean(value))
        return
      }
      if (value) {
        const video = state.view === 'watch' ? els.localVideo
          : state.view === 'player' ? els.streamVideo : null
        if (video && !document.fullscreenElement) await invoke('setFullscreen', true)
      } else if (document.fullscreenElement) {
        await document.exitFullscreen()
      } else if (document.body.classList.contains('is-player-fullscreen')) {
        await invoke('setFullscreen', false)
      }
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  function toggleFullscreen () {
    setFullscreen(!document.body.classList.contains('is-player-fullscreen'))
  }

  function syncFullscreen (active) {
    const next = Boolean(active)
    document.body.classList.toggle('is-player-fullscreen', next)
    if (androidPlayerAvailable()) {
      api.androidPlayer.setFullscreen(next).catch(() => {})
      scheduleAndroidPlayerRect()
    }
  }

  function pictureInPictureVideo (target) {
    return target === 'local' ? els.localVideo : els.streamVideo
  }

  function exitPictureInPicture (video) {
    if (!video || document.pictureInPictureElement !== video) return
    if (typeof document.exitPictureInPicture !== 'function') return
    document.exitPictureInPicture().then(syncPictureInPictureButtons).catch(() => {})
  }

  function syncPictureInPictureButtons () {
    const active = document.pictureInPictureElement
    const streamActive = Boolean(active && active === els.streamVideo)
    const localActive = Boolean(active && active === els.localVideo)
    if (els.streamPipButton) {
      els.streamPipButton.classList.toggle('is-active', streamActive)
      els.streamPipButton.setAttribute('aria-pressed', streamActive ? 'true' : 'false')
      const label = streamActive ? 'Exit Picture-in-Picture' : 'Picture-in-Picture'
      els.streamPipButton.title = label
      els.streamPipButton.setAttribute('aria-label', label)
    }
    if (els.localPipButton) {
      els.localPipButton.classList.toggle('is-active', localActive)
      els.localPipButton.setAttribute('aria-pressed', localActive ? 'true' : 'false')
      const label = localActive ? 'Exit Picture-in-Picture' : 'Picture-in-Picture'
      els.localPipButton.title = label
      els.localPipButton.setAttribute('aria-label', label)
      if (els.localPipLabel) els.localPipLabel.textContent = localActive ? 'Exit picture in picture' : 'Picture in picture'
    }
  }

  async function togglePictureInPicture (target) {
    const video = pictureInPictureVideo(target)
    if (!video) return
    if (!document.pictureInPictureEnabled || typeof video.requestPictureInPicture !== 'function') {
      showToast('Picture-in-Picture is not available.', 'error')
      return
    }
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture()
        return
      }
      if (!video.currentSrc && !video.srcObject) {
        showToast('Start playing a video first.', 'error')
        return
      }
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      await video.requestPictureInPicture()
    } catch (error) {
      const message = error?.name === 'NotAllowedError'
        ? 'Picture-in-Picture was blocked.'
        : 'Picture-in-Picture is not available for this video.'
      showToast(message, 'error')
    }
  }

  function updateRemaining (video, label, duration = video.duration) {
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(video.currentTime)) {
      label.textContent = 'Time remaining unavailable'
      return
    }
    const seconds = Math.max(0, Math.ceil(duration - video.currentTime))
    label.textContent = `${seconds ? formatDuration(seconds) : '0:00'} remaining`
  }

  function streamErrorText (video) {
    const code = video.error?.code
    if (code === 4) return 'This format or codec is not supported by the built-in player. You can still download the file.'
    if (code === 3) return 'The video data could not be decoded. It may use a codec the built-in player does not support.'
    if (code === 2) return 'The stream stopped before it finished. Check your connection and try again.'
    return 'The video could not be played. Try again, or download it for later.'
  }

  function loadStreamSource (stream) {
    const video = els.streamVideo
    const transition = state.streamSwitch
    state.streamSwitch = null
    exitPictureInPicture(video)

    resetProgressTracking('stream')
    clearNextUp('stream')
    mseStop()
    pauseVideo(video)
    video.removeAttribute('src')
    video.load()
    applyPlaybackRate(video)

    if (androidPlayerAvailable()) {
      const startTime = transition?.startTime > 0.5 ? transition.startTime : 0
      const autoplay = transition ? Boolean(transition.autoplay) : true
      androidPlayerLoad('stream', stream, { startTime, autoplay })
      setStreamLoader('hidden')
      return
    }

    if (stream.local) {
      setStreamLoader('loading', 'Opening saved video…', 'Loading from your Library.')
    } else if (stream.videoTranscode) {
      setStreamLoader('loading', 'Preparing video…', 'Converting the video for the built-in player. This can take longer on slower computers.')
    } else if (stream.transcode) {
      const audioCodec = String(stream.audioCodec || '').toLowerCase()
      if (DIRECT_AUDIO_CODECS.has(audioCodec)) {
        setStreamLoader('loading', 'Preparing playback…', 'Repackaging the video for the built-in player.')
      } else {
        setStreamLoader('loading', 'Preparing audio…', `Converting ${String(stream.audioCodec || 'unsupported').toUpperCase()} audio to AAC for the built-in player.`)
      }
    } else {
      setStreamLoader('loading', 'Waiting for video data…', 'Playback starts when enough data arrives from peers.')
    }

    if (canPlayWithMse(stream)) {
      mseStart(stream, {
        startTime: transition?.startTime > 0.5 ? transition.startTime : 0,
        autoplay: transition ? Boolean(transition.autoplay) : true
      })
      return
    }

    video.src = stream.url
    video.load()
    applyPlaybackRate(video)

    if (transition?.startTime > 0.5) {
      const applyTime = () => {
        try {
          const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
          const max = duration ? Math.max(0, duration - 0.25) : transition.startTime
          video.currentTime = Math.min(transition.startTime, max)
        } catch {}
      }
      video.addEventListener('loadedmetadata', applyTime, { once: true })
      if (video.readyState >= 1) {
        video.removeEventListener('loadedmetadata', applyTime)
        applyTime()
      }
    }

    const shouldPlay = transition ? Boolean(transition.autoplay) : true
    if (shouldPlay) {
      const playPromise = video.play()
      if (playPromise?.catch) playPromise.catch(() => {})
    } else {
      const hideOnLoad = () => {
        if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
      }
      video.addEventListener('loadedmetadata', hideOnLoad, { once: true })
      video.addEventListener('canplay', hideOnLoad, { once: true })
    }
  }

  // ------------------------------------------------------------ MSE playback
  // A progressive fragmented MP4 has no duration or seek support in the native
  // player. For transcoded streams the fragments are fed into Media Source
  // Extensions instead: the timeline is declared from the probe, seeking works,
  // and a seek restarts the conversion at the requested position.

  const MSE_MAX_QUEUE_BYTES = 24 * 1024 * 1024
  let mseUpgradeTimer = null

  function scheduleMseUpgrade (stream, attempt = 0) {
    if (androidPlayerAvailable()) return
    clearTimeout(mseUpgradeTimer)
    if (!stream || stream.local || !stream.transcode || stream.duration || attempt > 6) return

    mseUpgradeTimer = setTimeout(async () => {
      const current = state.activeStream
      if (!current || current.infoHash !== stream.infoHash || current.fileIndex !== stream.fileIndex) return
      try {
        // The first probe timed out. Playback has cached the header pieces by
        // now, so probing again usually succeeds and enables direct play or MSE.
        const result = await invoke('streamFile', stream.infoHash, stream.fileIndex, { audioIndex: stream.audioIndex || 0 })
        if (!result || (result.transcode && !canPlayWithMse(result))) {
          scheduleMseUpgrade(stream, attempt + 1)
          return
        }
        const video = els.streamVideo
        const autoplay = !video.paused
        const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
        const saved = resumeTimeFor(current.playback?.position, current.playback?.duration || current.duration)
        const startTime = currentTime > 0.5 ? currentTime : saved
        state.activeStream = { ...current, ...result }
        state.streamSwitch = { autoplay, startTime }
        state.loadedStreamKey = `${state.activeStream.infoHash}:${state.activeStream.fileIndex}:${state.activeStream.url}`
        loadStreamSource(state.activeStream)
        renderPlaybackInfo()
      } catch {
        scheduleMseUpgrade(stream, attempt + 1)
      }
    }, attempt === 0 ? 2000 : Math.min(20000, 5000 * attempt))
  }

  function canPlayWithMse (stream) {
    return Boolean(stream?.transcode && Number(stream.duration) > 0 && typeof window.MediaSource === 'function')
  }

  function mseIsBuffered (time, tolerance = 0.4) {
    const buffered = (state.mse.video || els.streamVideo).buffered
    for (let index = 0; index < buffered.length; index += 1) {
      if (time >= buffered.start(index) - tolerance && time <= buffered.end(index) - tolerance) return true
    }
    return false
  }

  function mseStop () {
    const mse = state.mse
    mse.generation += 1
    mse.active = false
    try { mse.controller?.abort() } catch {}
    mse.controller = null
    try { mse.sourceBuffer?.abort() } catch {}
    mse.sourceBuffer = null
    mse.mediaSource = null
    mse.stream = null
    mse.video = null
    mse.queue = []
    mse.queuedBytes = 0
    for (const resolve of mse.drainWaiters.splice(0)) resolve()
    mse.readDone = false
    mse.seekTarget = null
    if (mse.objectUrl) {
      URL.revokeObjectURL(mse.objectUrl)
      mse.objectUrl = null
    }
  }

  function mseStart (stream, { startTime = 0, autoplay = true, video = els.streamVideo } = {}) {
    mseStop()
    const mse = state.mse
    const generation = mse.generation
    mse.active = true
    mse.stream = stream
    mse.video = video
    mse.duration = Number(stream.duration) || 0
    mse.autoplay = autoplay

    const mediaSource = new MediaSource()
    mse.mediaSource = mediaSource
    mse.objectUrl = URL.createObjectURL(mediaSource)
    video.src = mse.objectUrl
    video.load()
    applyPlaybackRate(video)

    mediaSource.addEventListener('sourceopen', () => {
      if (generation !== mse.generation || !mse.active) return
      mseFetch(generation, startTime).catch((error) => {
        if (generation !== mse.generation || !mse.active) return
        console.error('[streami] MSE playback failed, falling back', error)
        mseFallback(stream, autoplay, video, startTime)
      })
    }, { once: true })
  }

  function mseFallback (stream, autoplay, video, startTime = 0) {
    mseStop()
    video.src = stream.url
    video.load()
    applyPlaybackRate(video)
    if (startTime > 0.5) {
      const applyTime = () => {
        try {
          const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
          const max = duration ? Math.max(0, duration - 0.25) : startTime
          video.currentTime = Math.min(startTime, max)
        } catch {}
      }
      video.addEventListener('loadedmetadata', applyTime, { once: true })
      if (video.readyState >= 1) {
        video.removeEventListener('loadedmetadata', applyTime)
        applyTime()
      }
    }
    if (autoplay) {
      const playPromise = video.play()
      if (playPromise?.catch) playPromise.catch(() => {})
    }
  }

  function mseConcat (first, second) {
    if (first.length === 0) return second
    const merged = new Uint8Array(first.length + second.length)
    merged.set(first)
    merged.set(second, first.length)
    return merged
  }

  function mseEnqueue (chunk) {
    if (!chunk || chunk.byteLength === 0) return
    const mse = state.mse
    mse.queue.push(chunk)
    mse.queuedBytes += chunk.byteLength
    mseAppendNext()
  }

  function mseAppendNext () {
    const mse = state.mse
    const sourceBuffer = mse.sourceBuffer
    if (!sourceBuffer) return

    if (sourceBuffer.updating || mse.queue.length === 0) {
      if (mse.readDone && !sourceBuffer.updating && mse.queue.length === 0 && mse.mediaSource?.readyState === 'open') {
        try { mse.mediaSource.endOfStream() } catch {}
      }
      return
    }

    const chunk = mse.queue.shift()
    mse.queuedBytes -= chunk.byteLength
    for (const resolve of mse.drainWaiters.splice(0)) resolve()

    try {
      sourceBuffer.appendBuffer(chunk)
    } catch (error) {
      if (error?.name === 'QuotaExceededError') {
        // The SourceBuffer is full; retry once playback has consumed some.
        mse.queue.unshift(chunk)
        mse.queuedBytes += chunk.byteLength
        setTimeout(() => mseAppendNext(), 700)
      } else {
        console.error('[streami] MSE append failed', error)
      }
    }
  }

  function mseOnUpdateEnd () {
    const mse = state.mse
    if (!mse.active) return
    if (mse.seekTarget != null && mseIsBuffered(mse.seekTarget)) {
      const video = mse.video
      try { video.currentTime = mse.seekTarget } catch {}
      mse.seekTarget = null
      if (mse.autoplay) {
        const playPromise = video.play()
        if (playPromise?.catch) playPromise.catch(() => {})
      }
    }
    const buffer = mse.sourceBuffer
    if (buffer && !buffer.updating && mse.mediaSource?.readyState === 'open' &&
      buffer.buffered.length && mse.video.currentTime - buffer.buffered.start(0) > 90) {
      try {
        buffer.remove(0, mse.video.currentTime - 60)
        return
      } catch {}
    }
    mseAppendNext()
  }

  function mseOnSeeking (event) {
    const mse = state.mse
    if (!mse.active || !mse.sourceBuffer || (event && event.target !== mse.video)) return
    const video = mse.video
    const time = video.currentTime
    if (mseIsBuffered(time)) return
    // Outside the buffered range: restart the conversion from the target.
    mseStart(mse.stream, { startTime: time, autoplay: !video.paused, video })
  }

  function mseParseInitSegment (buffer) {
    let offset = 0
    while (offset + 8 <= buffer.length) {
      const view = new DataView(buffer.buffer, buffer.byteOffset + offset, buffer.byteLength - offset)
      let size = view.getUint32(0)
      const type = String.fromCharCode(buffer[offset + 4], buffer[offset + 5], buffer[offset + 6], buffer[offset + 7])
      let header = 8
      if (size === 1) {
        if (offset + 16 > buffer.length) return null
        size = Number(view.getBigUint64(8))
        header = 16
      }
      if (size < header) return null
      if (offset + size > buffer.length) return null
      if (type === 'moov') {
        const moov = buffer.subarray(offset, offset + size)
        const codecs = mseCodecs(moov)
        if (!codecs.video) return null
        return { init: buffer.subarray(0, offset + size), rest: buffer.subarray(offset + size), codecs }
      }
      offset += size
    }
    return null
  }

  function mseFindFourCC (bytes, text) {
    const codes = [...text].map((char) => char.charCodeAt(0))
    outer: for (let index = 0; index + 4 <= bytes.length; index += 1) {
      for (let inner = 0; inner < 4; inner += 1) {
        if (bytes[index + inner] !== codes[inner]) continue outer
      }
      return index
    }
    return -1
  }

  function mseCodecs (moov) {
    const codecs = { video: null, audio: null }
    const avcc = mseFindFourCC(moov, 'avcC')
    if (avcc >= 0 && avcc + 8 <= moov.length) {
      const hex = (value) => value.toString(16).padStart(2, '0')
      codecs.video = `avc1.${hex(moov[avcc + 5])}${hex(moov[avcc + 6])}${hex(moov[avcc + 7])}`
    }
    const av1c = mseFindFourCC(moov, 'av1C')
    if (!codecs.video && av1c >= 0 && av1c + 7 <= moov.length) {
      const profile = moov[av1c + 5] >> 5
      const level = (moov[av1c + 5] & 31).toString().padStart(2, '0')
      const flags = moov[av1c + 6]
      const tier = flags & 128 ? 'H' : 'M'
      const depth = flags & 64 ? (flags & 32 ? '12' : '10') : '08'
      codecs.video = `av01.${profile}.${level}${tier}.${depth}`
    }
    if (mseFindFourCC(moov, 'mp4a') >= 0) codecs.audio = 'mp4a.40.2'
    return codecs
  }

  async function mseFetch (generation, startTime) {
    const mse = state.mse
    const stream = mse.stream
    const controller = new AbortController()
    mse.controller = controller
    const video = mse.video

    const separator = stream.url.includes('?') ? '&' : '?'
    const response = await fetch(`${stream.url}${separator}start=${startTime.toFixed(3)}`, { signal: controller.signal })
    if (!response.ok || !response.body) throw new Error(`The stream answered with HTTP ${response.status}.`)
    const reader = response.body.getReader()

    let pending = new Uint8Array(0)
    let initDone = false

    while (true) {
      if (generation !== mse.generation) {
        reader.cancel().catch(() => {})
        return
      }
      if (mse.queuedBytes > MSE_MAX_QUEUE_BYTES) {
        await new Promise((resolve) => mse.drainWaiters.push(resolve))
        continue
      }
      const buffered = video.buffered
      if (initDone && buffered.length && buffered.end(buffered.length - 1) - video.currentTime > 60) {
        await new Promise((resolve) => setTimeout(resolve, 500))
        continue
      }

      const { done, value } = await reader.read()
      if (done) break
      if (generation !== mse.generation) {
        reader.cancel().catch(() => {})
        return
      }

      if (!initDone) {
        pending = mseConcat(pending, value)
        const parsed = mseParseInitSegment(pending)
        if (!parsed) continue
        initDone = true

        const mime = `video/mp4; codecs="${parsed.codecs.video}${parsed.codecs.audio ? `, ${parsed.codecs.audio}` : ''}"`
        if (!MediaSource.isTypeSupported(mime)) throw new Error(`MSE does not support ${mime}.`)
        const sourceBuffer = mse.mediaSource.addSourceBuffer(mime)
        sourceBuffer.timestampOffset = startTime
        sourceBuffer.addEventListener('updateend', mseOnUpdateEnd)
        mse.sourceBuffer = sourceBuffer
        try { mse.mediaSource.duration = mse.duration } catch {}
        mse.seekTarget = startTime > 0.25 ? startTime : null
        mseEnqueue(parsed.init)
        if (parsed.rest.length) mseEnqueue(parsed.rest)
        if (mse.autoplay && mse.seekTarget == null) {
          const playPromise = video.play()
          if (playPromise?.catch) playPromise.catch(() => {})
        }
      } else {
        mseEnqueue(value)
      }
    }

    mse.readDone = true
    mseAppendNext()
  }

  function restartNowPillAnimation () {
    const bars = els.streamNowPill?.querySelectorAll('.eq i')
    if (!bars?.length) return
    for (const bar of bars) bar.style.animation = 'none'
    void els.streamNowPill.offsetWidth
    for (const bar of bars) bar.style.animation = ''
  }

  function showPlaybackZone () {
    const wasHidden = els.playbackZone.classList.contains('hidden')
    els.playbackZone.classList.remove('hidden')
    if (wasHidden) restartNowPillAnimation()
  }

  function renderPlaybackZone () {
    const stream = state.activeStream
    if (!stream) {
      if (state.pendingStream) {
        renderPendingPlayback()
      } else {
        els.playbackZone.classList.add('hidden')
      }
      return
    }

    showPlaybackZone()
    const key = `${stream.infoHash}:${stream.fileIndex}:${stream.url}`
    if (state.loadedStreamKey !== key) {
      state.loadedStreamKey = key
      loadStreamSource(stream)
      if (state.view === 'player') {
        els.playbackZone.scrollIntoView({ behavior: 'instant', block: 'start' })
      }
    }
    renderPlaybackInfo()
    renderAudioTracks()
    if (androidPlayerActive('stream')) scheduleAndroidPlayerRect()
  }

  function streamIsDownloaded (stream) {
    if (!stream) return false
    if (stream.local) return true
    const torrent = state.snapshot?.torrents.find((item) => item.infoHash === stream.infoHash)
    if (!torrent) return false
    const file = torrentFilesFor(torrent).find((item) => item.index === stream.fileIndex)
    return Boolean(file?.done || (file && file.progress >= 1))
  }

  function renderPendingPlayback () {
    const pending = state.pendingStream
    const wasLocal = Boolean(els.streamNowPill?.classList.contains('is-local'))
    showPlaybackZone()
    if (els.streamNowLabel) els.streamNowLabel.textContent = 'Now streaming'
    if (els.streamNowPill) els.streamNowPill.classList.remove('is-local')
    if (wasLocal) restartNowPillAnimation()
    const torrent = findTorrent(pending.infoHash)
    setStreamLoader('loading', 'Preparing playback…', torrent?.peers
      ? `Connected to ${plural(torrent.peers, 'peer')}. Checking the video format.`
      : 'Waiting for peers and checking the video format.')
    const file = torrent?.files?.find((item) => item.index === pending.fileIndex)
    const title = file?.name || torrent?.name || 'Preparing stream…'
    els.streamTitle.textContent = title
    els.streamTitle.title = title
    els.streamSub.textContent = 'Waiting for the torrent…'
    setHtmlIfChanged(els.streamSaveSlot, '')
  }

  function renderPlaybackInfo () {
    const stream = state.activeStream
    if (!stream) return
    const torrent = state.snapshot?.torrents.find((item) => item.infoHash === stream.infoHash)

    setTextIfChanged(els.streamTitle, stream.title)
    if (els.streamTitle.title !== stream.title) els.streamTitle.title = stream.title
    const downloaded = streamIsDownloaded(stream)
    const wasLocal = Boolean(els.streamNowPill?.classList.contains('is-local'))
    setTextIfChanged(els.streamNowLabel, downloaded ? 'Now playing' : 'Now streaming')
    if (els.streamNowPill && wasLocal !== downloaded) els.streamNowPill.classList.toggle('is-local', downloaded)
    if (wasLocal && !downloaded) restartNowPillAnimation()
    const ext = extOf(stream.fileName) || 'VIDEO'
    const subParts = [ext, formatBytes(stream.size)]
    if (stream.local) subParts.push('Saved in Library')
    else if (torrent?.download?.status === 'paused') subParts.push('Download paused')
    else if (stream.transcode) {
      const conversions = []
      if (stream.videoTranscode) conversions.push(`${String(stream.videoCodec || 'Video').toUpperCase()} → H.264`)
      const audioCodec = String(stream.audioCodec || '').toLowerCase()
      if (!DIRECT_AUDIO_CODECS.has(audioCodec)) conversions.push(`${String(audioCodec || 'Audio').toUpperCase()} → AAC`)
      else if (!stream.videoTranscode) conversions.push('Converting to MP4')
      if (!stream.duration) conversions.push('seeking limited')
      subParts.push(conversions.join(' · '))
    } else subParts.push(downloaded ? 'Downloaded' : 'Streaming from torrent')
    setTextIfChanged(els.streamSub, subParts.join(' · '))

    const next = nextUpDescriptor('stream')
    if (els.streamNextButton) {
      els.streamNextButton.classList.toggle('hidden', !next)
      els.streamNextButton.title = next ? `Play ${next.title}` : ''
    }

    const stats = []
    if (torrent) {
      stats.push(plural(torrent.peers || 0, 'peer'))
      stats.push(`↓ ${formatSpeed(torrent.speed || 0)}`)
    }
    setTextIfChanged(els.streamStats, stats.join(' · '))

    if (stream.local) {
      setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state is-done">${icon('check')}In your Library</span>`)
      return
    }

    const download = torrent?.download
    if (download && download.fileIndices.includes(stream.fileIndex)) {
      const file = torrentFilesFor(torrent).find((item) => item.index === stream.fileIndex)
      const progress = Math.round(clamp01(file ? file.progress : 0) * 100)
      const done = Boolean(file?.done)
      if (download.status === 'error') {
        setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state">${icon('alert')}Download failed</span>`)
      } else if (download.status === 'paused') {
        setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state">${icon('pause')}Download paused</span>`)
      } else if (done) {
        setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state is-done">${icon('check')}Saved to Library</span>`)
      } else {
        setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state">${icon('download')}Saving… ${progress}%</span>`)
      }
      return
    }

    setHtmlIfChanged(els.streamSaveSlot, `<button class="btn btn-secondary btn-sm" type="button" data-action="download-current">${icon('download')}Save for later</button>`)
  }

  async function startStream (infoHash, fileIndex) {
    clearNextUp('stream')
    const generation = ++state.streamGeneration
    const pending = { infoHash, fileIndex }
    state.pendingStream = pending
    if (state.view !== 'player') setView('player')
    else renderCurrentView()

    try {
      const stream = await invoke('streamFile', infoHash, fileIndex)

      // Discard the result if the user closed the player or started another
      // stream while this one was still probing.
      if (generation !== state.streamGeneration) return

      if (state.activeStream && state.activeStream.url === stream.url) {
        if (state.streamLoaderMode === 'error') {
          retryStream()
          return
        }
        if (androidPlayerAvailable()) {
          if (androidPlayerActive('stream')) {
            api.androidPlayer.play().catch(() => {})
            showPlaybackZone()
            renderPlaybackInfo()
            return
          }
          state.loadedStreamKey = null
          renderCurrentView()
          return
        }
        showPlaybackZone()
        const playPromise = els.streamVideo.play()
        if (playPromise?.catch) playPromise.catch(() => {})
        renderPlaybackInfo()
        return
      }

      if (state.activeStream) savePlaybackProgress('stream', { force: true })
      const resume = resumeTimeFor(stream.playback?.position, stream.playback?.duration || stream.duration)
      state.activeStream = { ...stream, local: false }
      state.loadedStreamKey = null
      state.streamSwitch = { autoplay: true, startTime: resume }
      if (resume > 0) showToast(`Resuming from ${formatDuration(resume)}`)
      const torrent = findTorrent(stream.infoHash)
      const entity = torrent?.entity || null
      setSubtitleTarget(
        'stream',
        { kind: 'torrent', infoHash: stream.infoHash, fileIndex: stream.fileIndex },
        `${torrent?.name || ''} ${stream.fileName}`.trim(),
        entity ? { imdbId: entity.id, imdbType: entity.type } : {}
      )
      scheduleMseUpgrade(state.activeStream)
      renderCurrentView()
    } finally {
      if (state.pendingStream === pending) {
        state.pendingStream = null
        renderCurrentView()
      }
    }
  }

  function retryStream () {
    if (!state.activeStream) return
    const currentTime = playbackPosition('stream')
    const saved = resumeTimeFor(state.activeStream.playback?.position, state.activeStream.playback?.duration || state.activeStream.duration)
    state.streamSwitch = { autoplay: true, startTime: currentTime > 0.5 ? currentTime : saved }
    state.loadedStreamKey = null
    loadStreamSource(state.activeStream)
    state.loadedStreamKey = `${state.activeStream.infoHash}:${state.activeStream.fileIndex}:${state.activeStream.url}`
    renderPlaybackInfo()
  }

  function closeActiveStream ({ silent = false, skipRender = false } = {}) {
    // Stop everything the player page started: media elements, the MSE fetch
    // (which closes the transcode response and kills ffmpeg), timers, subtitle
    // tracks and pending selections.
    if (state.activeStream) savePlaybackProgress('stream', { force: true })
    androidPlayerStop('stream')
    exitPictureInPicture(els.streamVideo)
    pauseVideo(els.streamVideo)
    mseStop()
    clearTimeout(mseUpgradeTimer)
    if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)
    els.streamVideo.removeAttribute('src')
    els.streamVideo.load()
    state.activeStream = null
    state.pendingStream = null
    resetProgressTracking('stream')
    clearNextUp('stream')
    state.playerFilesKey = null
    state.streamGeneration += 1
    state.loadedStreamKey = null
    state.streamSwitch = null
    els.playerFiles.innerHTML = ''
    els.streamAudioGroup.classList.add('hidden')
    els.streamAudioSelect.innerHTML = ''
    state.audioTracksKey = null
    resetSubtitles('stream')
    setStreamLoader('hidden')
    els.playbackZone.classList.add('hidden')
    if (!silent && !skipRender) renderCurrentView()
  }

  function reconcileStream (snapshot) {
    const stream = state.activeStream
    if (!stream) return

    const video = els.streamVideo

    if (stream.local) {
      const entry = snapshot.library.find((item) => item.id === stream.entryId)
      if (!entry || !entry.url) {
        closeActiveStream({ silent: true, skipRender: true })
        return
      }
      if (entry.url !== stream.url) {
        const resumeTime = playbackPosition('stream')
        const wasPlaying = playbackIsPlaying('stream')
        state.activeStream = {
          ...stream,
          url: entry.url,
          title: entry.title,
          fileName: entry.fileName,
          size: entry.size
        }
        state.streamSwitch = { autoplay: wasPlaying, startTime: resumeTime }
        state.loadedStreamKey = null
      }
      return
    }

    const torrent = snapshot.torrents.find((item) => item.infoHash === stream.infoHash)
    const file = torrent ? torrentFilesFor(torrent).find((item) => item.index === stream.fileIndex) : null
    const filesPending = Boolean(torrent?.filesTruncated && !state.fullTorrentFiles.has(torrent.infoHash))

    if (torrent && torrent.status !== 'error' && (file || filesPending)) return

    // The download finished, so the active torrent became a Library item.
    const entry = snapshot.library.find((item) => item.infoHash === stream.infoHash && item.fileIndex === stream.fileIndex)
    if (entry && entry.url) {
      const resumeTime = playbackPosition('stream')
      const wasPlaying = playbackIsPlaying('stream')
      state.activeStream = {
        infoHash: entry.infoHash,
        fileIndex: entry.fileIndex,
        url: entry.url,
        title: entry.title,
        fileName: entry.fileName,
        size: entry.size,
        local: true,
        entryId: entry.id
      }
      state.streamSwitch = { autoplay: wasPlaying, startTime: resumeTime }
      state.loadedStreamKey = null
      setSubtitleTarget('stream', { kind: 'library', id: entry.id }, entry.fileName, entry.entityId ? { imdbId: entry.entityId, imdbType: entry.entityType } : {})
      showToast(`"${entry.title}" finished downloading. Now playing from your Library.`, 'success')
      return
    }

    closeActiveStream({ silent: true, skipRender: true })
  }

  // ------------------------------------------------------------- stream view

  function renderPlayerView () {
    // The Player page only exists while something is playing or probing.
    if (!state.activeStream && !state.pendingStream) {
      setView('discover')
      return
    }
    renderPlaybackZone()
    renderPlayerFiles()
  }

  /**
   * Playable files of the loaded torrent, below the player. Useful for season
   * packs and multi-video torrents: clicking a row switches playback.
   */
  function renderPlayerFiles () {
    const stream = state.activeStream
    const torrent = stream && !stream.local
      ? state.snapshot?.torrents?.find((item) => item.infoHash === stream.infoHash)
      : null
    if (torrent?.filesTruncated && !state.fullTorrentFiles.has(torrent.infoHash) && !state.pending.has(`files:${torrent.infoHash}`)) {
      loadTorrentFiles(torrent.infoHash).then(() => {
        if (state.view === 'player' && state.activeStream?.infoHash === torrent.infoHash) renderPlayerFiles()
      })
    }
    const files = torrentFilesFor(torrent)
      .filter((file) => file.isVideo || file.isAudio)
      .sort((a, b) => FILE_NAME_COLLATOR.compare(a.name, b.name))

    if (!torrent || files.length < 2) {
      state.playerFilesKey = null
      els.playerFiles.innerHTML = ''
      return
    }

    // This renders on every snapshot tick; skip when nothing visible changed.
    const key = `${stream.infoHash}:${stream.fileIndex}:${files.map((file) => `${file.index}-${file.done ? 'done' : Math.floor(clamp01(file.progress) * 10)}-${Math.floor(resumeTimeFor(file.playback?.position, file.playback?.duration))}`).join(',')}`
    if (key === state.playerFilesKey) return
    state.playerFilesKey = key

    els.playerFiles.innerHTML = `
      <section class="episode-section player-episode-section">
        <div class="section-head">
          <h2>Files<span class="section-label">${esc(torrent.name || '')}</span></h2>
          <span class="section-meta">${files.length} playable</span>
        </div>
        <div class="episode-list">${files.map((file, position) => renderPlayerFileRow(file, stream, position)).join('')}</div>
      </section>`
  }

  function renderPlayerFileRow (file, stream, position) {
    const active = file.index === stream.fileIndex
    const resume = resumeTimeFor(file.playback?.position, file.playback?.duration)
    const cta = active ? 'Playing' : resume > 0 ? `Resume ${formatDuration(resume)}` : file.done ? 'Play' : `${Math.round(clamp01(file.progress) * 100)}%`
    return `
      <button class="episode-row${active ? ' is-active' : ''}" type="button" data-action="player-file" data-hash="${esc(stream.infoHash)}" data-index="${file.index}">
        <span class="episode-num">${String(position + 1).padStart(2, '0')}</span>
        <span class="episode-name" title="${esc(file.path || file.name)}">${esc(file.name)}</span>
        <span class="episode-date">${esc(formatBytes(file.length))}</span>
        <span class="episode-cta">${esc(cta)}</span>
      </button>`
  }

  function renderBrowseTorrents () {
    renderStreamList()
    if (state.scrollToTorrent) {
      const card = els.torrentList.querySelector(`[data-torrent="${CSS.escape(state.scrollToTorrent)}"]`)
      if (card) {
        card.scrollIntoView({ block: 'start', behavior: 'smooth' })
        state.scrollToTorrent = null
      }
    }
  }

  function isFilePlaying (torrent, file) {
    return Boolean(
      state.activeStream &&
      !state.activeStream.local &&
      state.activeStream.infoHash === torrent.infoHash &&
      state.activeStream.fileIndex === file.index
    )
  }

  function torrentCardKey (torrent, savedIndices) {
    const download = torrent.download
    const files = torrent.files || []
    const fileKey = files.map((file) => `${file.index}:${file.done ? 1 : 0}:${Math.round(clamp01(file.progress) * 100)}:${Math.floor(resumeTimeFor(file.playback?.position, file.playback?.duration))}`).join(',')
    const pendingKey = [...state.pending].filter((key) => key.includes(torrent.infoHash)).sort().join(',')
    const activeKey = state.activeStream && !state.activeStream.local && state.activeStream.infoHash === torrent.infoHash ? state.activeStream.fileIndex : ''
    return JSON.stringify([
      torrent.infoHash, torrent.name, torrent.status, torrent.error, torrent.ready,
      torrent.totalLength, torrent.filesTotal, torrent.filesTruncated, torrent.peers, torrent.peerRetryAt,
      download ? [download.status, download.title, download.progress, download.downloadedBytes, download.totalLength, download.speed, download.etaMs, download.queuePosition, download.queueLength, download.fileCount, download.fileIndices] : null,
      fileKey,
      state.expanded.has(torrent.infoHash),
      state.fileQueries.get(torrent.infoHash) || '',
      state.fullTorrentFiles.has(torrent.infoHash),
      activeKey,
      pendingKey,
      savedIndices
    ])
  }

  function renderStreamList () {
    const torrents = state.snapshot.torrents
    if (torrents.length === 0) {
      state.torrentCardCache.clear()
      updateListHtml(els.torrentList, '')
      return
    }
    const activeHashes = new Set(torrents.map((torrent) => torrent.infoHash))
    for (const hash of state.torrentCardCache.keys()) {
      if (!activeHashes.has(hash)) state.torrentCardCache.delete(hash)
    }
    const savedByHash = new Map()
    for (const entry of state.snapshot.library) {
      let indices = savedByHash.get(entry.infoHash)
      if (!indices) {
        indices = []
        savedByHash.set(entry.infoHash, indices)
      }
      indices.push(entry.fileIndex)
    }
    for (const indices of savedByHash.values()) indices.sort((a, b) => a - b)
    const html = torrents.map((torrent) => {
      const key = torrentCardKey(torrent, savedByHash.get(torrent.infoHash) || [])
      const cached = state.torrentCardCache.get(torrent.infoHash)
      if (cached && cached.key === key) return cached.html
      const next = renderTorrentCard(torrent)
      state.torrentCardCache.set(torrent.infoHash, { key, html: next })
      return next
    }).join('')
    updateListHtml(els.torrentList, html)
  }

  // Progress updates arrive frequently. Keep existing controls alive when
  // their structure is unchanged so a click or keyboard focus is not lost.
  function updateListHtml (container, html) {
    const template = document.createElement('template')
    template.innerHTML = html
    syncListChildren(container, template.content)
  }

  /** Write HTML only when it changed, so innerHTML churn cannot eat clicks. */
  function setHtmlIfChanged (element, html) {
    if (element.innerHTML === html) return
    element.innerHTML = html
  }

  function setTextIfChanged (element, text) {
    if (element && element.textContent !== text) element.textContent = text
  }

  function syncListChildren (parent, source) {
    const next = [...source.childNodes]
    for (let index = 0; index < next.length; index++) {
      const incoming = next[index]
      const current = parent.childNodes[index]
      if (!current) {
        parent.appendChild(incoming.cloneNode(true))
      } else if (current.nodeType !== incoming.nodeType || current.nodeName !== incoming.nodeName ||
        (current.nodeType === Node.ELEMENT_NODE && current.getAttribute('data-torrent') !== incoming.getAttribute('data-torrent'))) {
        parent.replaceChild(incoming.cloneNode(true), current)
      } else if (current.nodeType === Node.ELEMENT_NODE) {
        for (const attribute of [...current.attributes]) {
          if (!incoming.hasAttribute(attribute.name)) current.removeAttribute(attribute.name)
        }
        for (const attribute of incoming.attributes) {
          if (current.getAttribute(attribute.name) !== attribute.value) current.setAttribute(attribute.name, attribute.value)
        }
        syncListChildren(current, incoming)
      } else if (current.nodeValue !== incoming.nodeValue) {
        current.nodeValue = incoming.nodeValue
      }
    }
    while (parent.childNodes.length > next.length) parent.lastChild.remove()
  }

  function renderTorrentCard (torrent) {
    if (torrent.status === 'error') return renderErrorCard(torrent)
    if (!torrent.ready) return renderLoadingCard(torrent)
    return renderReadyCard(torrent)
  }

  function removeTorrentButton (torrent, label = 'Remove torrent') {
    return `<button class="icon-btn danger-hover" type="button" data-action="remove-torrent" data-hash="${esc(torrent.infoHash)}" title="${esc(label)}" aria-label="${esc(label)}">${icon('trash')}</button>`
  }

  function renderLoadingCard (torrent) {
    const title = torrent.download?.title || torrent.name
    const peers = torrent.peers || 0
    const subText = torrent.download
      ? 'Checking saved data and looking for peers. Your download continues when the torrent is ready.'
      : peers
        ? 'Waiting for file details from a connected peer.'
        : 'Waiting for a peer to provide file details. Some torrents may take longer.'
    return `
      <article class="torrent-card" data-torrent="${esc(torrent.infoHash)}">
        <div class="torrent-head">
          <div class="torrent-badge" style="--hue: ${hueOf(torrent.infoHash)}">${icon('film')}</div>
          <div class="torrent-title">
            <div class="torrent-name-row">
              <h2 class="torrent-name">${esc(title)}</h2>
              <span class="status-pill"><span class="pill-dot"></span>Loading</span>
            </div>
            <div class="torrent-meta"><span>${esc(torrent.infoHash.slice(0, 12))}…</span>${peerCountMarkup(torrent)}</div>
          </div>
          <div class="torrent-head-actions">${torrentDetailsButton(torrent)}${removeTorrentButton(torrent)}</div>
        </div>
        <div class="torrent-loading">
          <span class="spinner" aria-hidden="true"></span>
          <div><strong>${peers ? 'Fetching file details…' : 'Looking for peers…'}</strong><p>${esc(subText)}</p></div>
        </div>
      </article>`
  }

  function renderErrorCard (torrent) {
    const title = torrent.download?.title || torrent.name
    return `
      <article class="torrent-card" data-torrent="${esc(torrent.infoHash)}">
        <div class="torrent-head">
          <div class="torrent-badge is-error">${icon('alert')}</div>
          <div class="torrent-title">
            <div class="torrent-name-row">
              <h2 class="torrent-name">${esc(title)}</h2>
              <span class="status-pill is-error"><span class="pill-dot"></span>Error</span>
            </div>
            <div class="torrent-meta"><span>${esc(torrent.infoHash.slice(0, 12))}…</span></div>
          </div>
          <div class="torrent-head-actions">${torrentDetailsButton(torrent)}${removeTorrentButton(torrent)}</div>
        </div>
        <div class="torrent-error">${icon('alert')}<div>${esc(torrent.error || 'This torrent stopped with an error.')}</div></div>
      </article>`
  }

  function fileDisplayRank (file) {
    if (file.canStream) return 1
    if (file.isVideo) return 2
    if (file.isAudio) return 3
    return 4
  }

  function torrentFileQuery (hash) {
    return state.fileQueries.get(hash) || ''
  }

  function torrentFileMatches (file, query) {
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (!tokens.length) return true
    const haystack = `${file.name || ''} ${file.path || ''}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  }

  function renderTorrentFileList (torrent) {
    const download = torrent.download
    const selectedSet = new Set(download?.fileIndices || [])
    const savedSet = new Set(state.snapshot.library.filter((entry) => entry.infoHash === torrent.infoHash).map((entry) => entry.fileIndex))
    const paused = download?.status === 'paused'
    const failed = download?.status === 'error'
    const expanded = state.expanded.has(torrent.infoHash)
    const files = torrentFilesFor(torrent)
    const filesByIndex = new Map(files.map((file) => [file.index, file]))
    const totalFiles = Number.isFinite(torrent.filesTotal) ? torrent.filesTotal : files.length

    // Torrent metadata and file indices stay fixed for the session.
    let order = state.fileOrder.get(torrent.infoHash)
    if (!order) {
      order = [...files].sort((a, b) =>
        fileDisplayRank(a) - fileDisplayRank(b) || a.index - b.index
      ).map((file) => file.index)
      state.fileOrder.set(torrent.infoHash, order)
    }
    const playingIndex = state.activeStream && !state.activeStream.local &&
      state.activeStream.infoHash === torrent.infoHash ? state.activeStream.fileIndex : null
    const ordered = playingIndex == null ? order : [playingIndex, ...order.filter((index) => index !== playingIndex)]
    const query = torrentFileQuery(torrent.infoHash).trim()
    const matching = query
      ? ordered.filter((index) => {
          const file = filesByIndex.get(index)
          return file && torrentFileMatches(file, query)
        })
      : ordered
    const visibleFiles = (query || expanded ? matching : matching.slice(0, FILE_PREVIEW_LIMIT))
      .map((index) => filesByIndex.get(index)).filter(Boolean)
    const rows = visibleFiles.map((file) => renderFileRow(torrent, file, { selectedSet, savedSet, paused, failed })).join('')
    const hiddenCount = query ? matching.length - visibleFiles.length : totalFiles - visibleFiles.length
    let moreButton = ''
    if (!query && totalFiles > FILE_PREVIEW_LIMIT) {
      const label = expanded ? 'Show fewer files' : `Show ${hiddenCount} more ${hiddenCount === 1 ? 'file' : 'files'}`
      moreButton = `<button class="show-more" type="button" data-action="toggle-files" data-hash="${esc(torrent.infoHash)}">${icon('chevron-down')}${esc(label)}</button>`
    }
    const empty = query && matching.length === 0
      ? `<div class="file-empty">No files match "${esc(query)}". <button class="btn btn-quiet btn-sm" type="button" data-action="clear-file-filter" data-hash="${esc(torrent.infoHash)}">Clear filter</button></div>`
      : ''
    return `${rows}${empty}${moreButton}`
  }

  function updateTorrentFileFilter (hash, query) {
    const torrent = findTorrent(hash)
    if (!torrent) return
    const value = String(query || '')
    if (value.trim()) state.fileQueries.set(hash, value)
    else state.fileQueries.delete(hash)
    const card = els.torrentList.querySelector(`[data-torrent="${CSS.escape(hash)}"]`)
    const list = card?.querySelector('[data-file-list]')
    if (list) setHtmlIfChanged(list, renderTorrentFileList(torrent))
    const search = card?.querySelector('[data-file-search]')
    if (search) {
      if (search.value !== value) search.value = value
      search.closest('.file-search')?.classList.toggle('has-query', Boolean(value.trim()))
    }
    if (value.trim() && torrent.filesTruncated && !state.fullTorrentFiles.has(hash) && !state.pending.has(`files:${hash}`)) {
      loadTorrentFiles(hash).then(() => {
        if ((state.fileQueries.get(hash) || '') === value) updateTorrentFileFilter(hash, value)
      })
    }
  }

  function renderReadyCard (torrent) {
    const download = torrent.download
    const selectedSet = new Set(download?.fileIndices || [])
    const savedSet = new Set(state.snapshot.library.filter((entry) => entry.infoHash === torrent.infoHash).map((entry) => entry.fileIndex))
    const paused = download?.status === 'paused'
    const failed = download?.status === 'error'
    const files = torrentFilesFor(torrent)
    const fullLoaded = Boolean(state.fullTorrentFiles.get(torrent.infoHash))
    const totalFiles = Number.isFinite(torrent.filesTotal) ? torrent.filesTotal : files.length

    const videoCount = files.filter((file) => file.isVideo).length
    const metaParts = [plural(totalFiles, 'file'), formatBytes(torrent.totalLength)]
    if (videoCount > 0 && (!torrent.filesTruncated || fullLoaded)) metaParts.push(plural(videoCount, 'video'))

    let statusPill = '<span class="status-pill is-ready"><span class="pill-dot"></span>Ready</span>'
    if (download) {
      if (failed) statusPill = '<span class="status-pill is-error"><span class="pill-dot"></span>Failed</span>'
      else if (paused) statusPill = '<span class="status-pill is-paused"><span class="pill-dot"></span>Paused</span>'
      else if (download.status === 'queued') statusPill = '<span class="status-pill is-paused"><span class="pill-dot"></span>Queued</span>'
      else if (download.progress >= 1) statusPill = '<span class="status-pill is-downloading"><span class="pill-dot"></span>Finishing</span>'
      else statusPill = '<span class="status-pill is-downloading"><span class="pill-dot"></span>Downloading</span>'
    }

    const missingCount = fullLoaded || !torrent.filesTruncated
      ? files.filter((file) => !selectedSet.has(file.index) && !savedSet.has(file.index)).length
      : Math.max(0, totalFiles - new Set([...selectedSet, ...savedSet]).size)
    const canDownloadAll = missingCount > 0 && !paused && !failed

    const downloadAllPending = state.pending.has(`download-all:${torrent.infoHash}`)
    const downloadAllButton = canDownloadAll
      ? `<button class="btn btn-secondary btn-sm" type="button" data-action="download-all" data-hash="${esc(torrent.infoHash)}" ${downloadAllPending ? 'disabled' : ''}>${icon('download')}${downloadAllPending ? 'Starting…' : 'Download all'}</button>`
      : ''

    const query = torrentFileQuery(torrent.infoHash)
    const fileSearch = totalFiles > 8 || query.trim()
      ? `<div class="file-search${query.trim() ? ' has-query' : ''}">
          <span class="file-search-icon" aria-hidden="true">${icon('search')}</span>
          <input class="file-search-input" type="search" value="${esc(query)}" placeholder="Filter files…" aria-label="Filter files in ${esc(torrent.name)}" data-file-search="${esc(torrent.infoHash)}" autocomplete="off" spellcheck="false">
          <button class="icon-btn file-search-clear" type="button" data-action="clear-file-filter" data-hash="${esc(torrent.infoHash)}" title="Clear file filter" aria-label="Clear file filter">${icon('x')}</button>
        </div>`
      : ''
    const fileSection = files.length > 0
      ? `${fileSearch}<div class="file-list" data-file-list="${esc(torrent.infoHash)}">${renderTorrentFileList(torrent)}</div>`
      : ''

    return `
      <article class="torrent-card" data-torrent="${esc(torrent.infoHash)}">
        <div class="torrent-head">
          <div class="torrent-badge" style="--hue: ${hueOf(torrent.infoHash)}">${icon('film')}</div>
          <div class="torrent-title">
            <div class="torrent-name-row">
              <h2 class="torrent-name">${esc(torrent.name)}</h2>
              ${statusPill}
            </div>
            <div class="torrent-meta">${metaParts.map((part) => `<span>${esc(part)}</span>`).join('')}${peerCountMarkup(torrent)}</div>
          </div>
          <div class="torrent-head-actions">
            ${downloadAllButton}
            ${torrentDetailsButton(torrent)}
            ${removeTorrentButton(torrent)}
          </div>
        </div>
        ${fileSection}
        ${download ? renderDownloadPanel(torrent) : ''}
      </article>`
  }

  function renderFileRow (torrent, file, { selectedSet, savedSet, paused, failed }) {
    const selected = selectedSet.has(file.index)
    const saved = savedSet.has(file.index) && !selected
    const playing = isFilePlaying(torrent, file)
    const progress = Math.round(clamp01(file.progress) * 100)
    const ext = extOf(file.name)
    const typeClass = file.isVideo ? ' is-video' : file.isAudio ? ' is-audio' : ''
    const fileIcon = file.isVideo || file.isAudio ? 'film' : 'file'
    const streamPending = state.pending.has(`stream:${torrent.infoHash}:${file.index}`)
    const downloadPending = state.pending.has(`download:${torrent.infoHash}:${file.index}`)

    const meta = [`<span>${esc(formatBytes(file.length))}</span>`]
    if (ext) meta.push(`<span>${esc(ext)}</span>`)
    const resume = resumeTimeFor(file.playback?.position, file.playback?.duration)
    if (resume > 0) meta.push(`<span>Resume ${esc(formatDuration(resume))}</span>`)
    if (selected && !file.done) meta.push(`<span>${progress}% downloaded</span>`)

    let actions = ''

    if (playing) {
      actions += `<span class="row-playing">${icon('play')}Playing</span>`
    } else if (streamPending) {
      actions += '<button class="btn btn-quiet btn-sm" type="button" disabled>Connecting…</button>'
    } else if (file.canStream) {
      const disabledAttrs = paused
        ? 'disabled title="Resume the download to stream this file."'
        : `title="Stream ${esc(file.name)}"`
      actions += `<button class="btn btn-quiet btn-sm" type="button" data-action="stream-file" data-hash="${esc(torrent.infoHash)}" data-index="${file.index}" ${disabledAttrs}>${icon('play')}Stream</button>`
    }

    if (selected) {
      actions += `<span class="state-pill${file.done ? ' is-done' : ''}">${file.done ? `${icon('check')}Saved` : `${progress}%`}</span>`
    } else if (saved && !failed) {
      actions += `<span class="state-pill is-done">${icon('check')}Saved</span>`
    } else if (!failed && downloadPending) {
      actions += '<button class="btn btn-secondary btn-sm" type="button" disabled>Starting…</button>'
    } else if (!failed) {
      actions += `<button class="btn btn-secondary btn-sm" type="button" data-action="download-file" data-hash="${esc(torrent.infoHash)}" data-index="${file.index}">${icon('download')}Download</button>`
    }

    const progressBar = selected && !file.done
      ? `<div class="file-progress"><span style="width: ${progress}%"></span></div>`
      : ''

    return `
      <div class="file-row${playing ? ' is-active' : ''}">
        <span class="file-icon${typeClass}">${icon(fileIcon)}</span>
        <div class="file-info">
          <div class="file-name" title="${esc(file.path || file.name)}">${esc(file.name)}</div>
          <div class="file-meta">${meta.join('')}</div>
          ${progressBar}
        </div>
        <div class="file-actions">${actions}</div>
      </div>`
  }

  function peerRetryButton (torrent) {
    if (torrent.peers || !torrent.peerRetryAt || torrent.download?.status !== 'downloading') return ''
    return `<button class="btn btn-secondary btn-sm" type="button" data-action="retry-peers" data-hash="${esc(torrent.infoHash)}">${icon('retry')}Retry peers</button>`
  }

  function queueMoveButtons (torrent, status) {
    if (status !== 'queued') return []
    const download = torrent.download
    const position = download.queuePosition || 0
    const total = download.queueLength || 0
    const title = download.title || torrent.name
    return [
      `<button class="icon-btn" type="button" data-action="move-download" data-hash="${esc(torrent.infoHash)}" data-direction="up" title="Move up in queue" aria-label="Move ${esc(title)} up in queue"${position <= 1 ? ' disabled' : ''}>${icon('chevron-up')}</button>`,
      `<button class="icon-btn" type="button" data-action="move-download" data-hash="${esc(torrent.infoHash)}" data-direction="down" title="Move down in queue" aria-label="Move ${esc(title)} down in queue"${total <= 1 || position >= total ? ' disabled' : ''}>${icon('chevron-down')}</button>`
    ]
  }

  function renderDownloadPanel (torrent) {
    const download = torrent.download
    const percent = Math.round(clamp01(download.progress) * 100)
    const status = download.status

    const panelClass = status === 'paused' ? ' is-paused' : status === 'error' ? ' is-error' : ''
    const eyebrow = status === 'paused'
      ? 'On hold'
      : status === 'error'
        ? 'Needs attention'
        : status === 'queued'
          ? 'In the queue'
          : 'Saving to your Library'
    const headline = status === 'paused'
      ? 'Download paused'
      : status === 'error'
        ? 'Download failed'
        : status === 'queued'
          ? 'Waiting to download'
          : percent >= 100
            ? 'Finishing up…'
            : 'Download in progress'

    const stats = [`<span class="dl-percent">${percent}%</span>`]
    if (status === 'downloading') {
      stats.push(`<span>${esc(formatSpeed(download.speed))}</span>`)
      if (download.etaMs != null) stats.push(`<span>${esc(formatEta(download.etaMs))} left</span>`)
      stats.push(peerCountMarkup(torrent))
    } else if (status === 'paused') {
      stats.push('<span>Paused</span>')
    } else if (status === 'error') {
      stats.push('<span>Stopped</span>')
    } else if (status === 'queued') {
      stats.push(`<span>${download.queuePosition ? `Queue #${download.queuePosition}${download.queueLength ? ` of ${download.queueLength}` : ''}` : 'Queued'}</span>`)
    }

    let note
    if (status === 'paused') note = 'Saved data is kept. Resume when you are ready.'
    else if (status === 'error') note = 'The torrent stopped. Retry, or remove it and add the torrent again.'
    else if (status === 'queued') note = 'Starts automatically when a slot frees. Use the arrows to change its place.'
    else if (!torrent.peers && torrent.peerRetryAt) note = 'Waiting for connected peers. You can retry discovery after the cooldown.'
    else note = 'Keep Streami open until this finishes. You can keep streaming meanwhile.'

    const sizeText = download.totalLength > 0
      ? `${plural(download.fileCount, 'file')} · ${formatBytes(download.downloadedBytes)} of ${formatBytes(download.totalLength)}`
      : plural(download.fileCount, 'file')

    const buttons = []
    if (status === 'paused') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="resume-download" data-hash="${esc(torrent.infoHash)}">${icon('play')}Resume</button>`)
    } else if (status === 'downloading' || status === 'queued') {
      buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="pause-download" data-hash="${esc(torrent.infoHash)}">${icon('pause')}Pause</button>`)
    } else if (status === 'error') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="retry-download" data-hash="${esc(torrent.infoHash)}">${icon('retry')}Retry</button>`)
    }
    buttons.push(...queueMoveButtons(torrent, status))
    buttons.push(peerRetryButton(torrent))
    buttons.push(`<button class="btn btn-quiet btn-sm btn-cancel" type="button" data-action="remove-torrent" data-hash="${esc(torrent.infoHash)}">${status === 'error' ? 'Remove' : 'Cancel'}</button>`)

    return `
      <div class="download-panel${panelClass}">
        <div class="dl-head">
          <div>
            <span class="eyebrow">${esc(eyebrow)}</span>
            <strong>${esc(headline)}</strong>
          </div>
          <div class="dl-stats">${stats.join('')}</div>
        </div>
        <div class="progress" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width: ${percent}%"></span></div>
        <div class="dl-foot">
          <p>${esc(sizeText)}. ${esc(note)}</p>
          <div class="dl-buttons">${buttons.join('')}</div>
        </div>
      </div>`
  }

  // ------------------------------------------------------------ library view

  function isSeriesEntry (entry) {
    return entry.entityType === 'series' || Boolean(parseEntryEpisode(entry))
  }

  function filterLibraryEntries (library) {
    const tokens = state.libraryView.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const filter = state.libraryView.filter
    return library.filter((entry) => {
      const series = isSeriesEntry(entry)
      if (filter === 'series' && !series) return false
      if (filter === 'movie' && series) return false
      if (tokens.length) {
        const haystack = `${entry.title || ''} ${entry.entityTitle || ''} ${entry.fileName || ''}`.toLowerCase()
        if (!tokens.every((token) => haystack.includes(token))) return false
      }
      return true
    })
  }

  function libraryGroupSize (group) {
    return group.entries.reduce((sum, entry) => sum + (entry.size || 0), 0)
  }

  function sortLibraryGroups (groups, sort) {
    if (sort === 'title') return [...groups].sort((a, b) => FILE_NAME_COLLATOR.compare(a.title || '', b.title || ''))
    if (sort === 'size') return [...groups].sort((a, b) => libraryGroupSize(b) - libraryGroupSize(a))
    return [...groups].sort((a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime())
  }

  function syncLibraryToolbar () {
    if (els.librarySearch && els.librarySearch.value !== state.libraryView.query) {
      els.librarySearch.value = state.libraryView.query
    }
    if (els.librarySort && els.librarySort.value !== state.libraryView.sort) {
      els.librarySort.value = state.libraryView.sort
    }
    for (const tab of els.libraryFilter?.querySelectorAll('[data-filter]') || []) {
      const active = tab.dataset.filter === state.libraryView.filter
      tab.classList.toggle('is-active', active)
      tab.setAttribute('aria-pressed', active ? 'true' : 'false')
    }
  }

  function libraryRenderKey (snapshot, downloads) {
    return JSON.stringify({
      view: state.libraryView,
      expanded: [...state.expandedSeries],
      matching: [...state.matching],
      matchingAll: state.matchingAll,
      library: snapshot.library.map((entry) => [
        entry.id, entry.infoHash, entry.fileIndex, entry.title, entry.entityTitle,
        entry.fileName, entry.size, entry.mediaType, entry.entityType, entry.entityId,
        entry.season, entry.episode, entry.addedAt, entry.progress, entry.duration,
        entry.lastPlayedAt, entry.posterUrl, entry.thumbUrl, entry.url, entry.canPlay, entry.exists,
        entry.source
      ]),
      downloads: downloads.map((torrent) => [
        torrent.infoHash, torrent.name, torrent.status, torrent.error, torrent.ready,
        torrent.peers, torrent.peerRetryAt,
        torrent.download.status, torrent.download.title, torrent.download.progress,
        torrent.download.downloadedBytes, torrent.download.totalLength,
        torrent.download.speed, torrent.download.etaMs, torrent.download.queuePosition,
        torrent.download.queueLength, torrent.download.fileCount
      ])
    })
  }

  function renderLibrary () {
    const snapshot = state.snapshot
    const downloads = snapshot.torrents.filter((torrent) => torrent.download)
    const library = snapshot.library
    const key = libraryRenderKey(snapshot, downloads)
    if (key === state.libraryRenderKey) return
    state.libraryRenderKey = key
    const filteredLibrary = filterLibraryEntries(library)

    if (els.libraryToolbar) els.libraryToolbar.classList.toggle('hidden', library.length === 0)
    syncLibraryToolbar()
    const unmatchedCount = library.filter((entry) => !entry.entityId).length
    if (els.matchAllLibrary) {
      els.matchAllLibrary.classList.toggle('hidden', unmatchedCount === 0)
      els.matchAllLibrary.disabled = state.matchingAll || unmatchedCount === 0
      els.matchAllLibrary.innerHTML = `${icon(state.matchingAll ? 'retry' : 'sparkles')}${state.matchingAll ? 'Matching…' : `Match all${unmatchedCount ? ` (${unmatchedCount})` : ''}`}`
    }

    let html = ''

    const continueItems = continueWatchingEntries(filteredLibrary)
    if (continueItems.length > 0) {
      html += `
        <section class="library-section continue-section">
          <div class="section-head">
            <h2>Continue watching</h2>
            <span class="section-meta">${esc(plural(continueItems.length, 'video'))}</span>
          </div>
          <div class="continue-row">${continueItems.map(renderContinueCard).join('')}</div>
        </section>`
    }

    if (downloads.length > 0) {
      const activeDownloads = downloads.filter((torrent) => torrent.ready && (torrent.download.status === 'downloading' || torrent.download.status === 'queued'))
      const pausedDownloads = downloads.filter((torrent) => torrent.ready && torrent.download.status === 'paused')
      const downloadControls = [
        activeDownloads.length > 0 ? `<button class="btn btn-secondary btn-sm" type="button" data-action="pause-all-downloads">${icon('pause')}Pause all</button>` : '',
        pausedDownloads.length > 0 ? `<button class="btn btn-primary btn-sm" type="button" data-action="resume-all-downloads">${icon('play')}Resume all</button>` : ''
      ].join('')
      html += `
        <section class="library-section">
          <div class="section-head">
            <h2>Downloading</h2>
            <span class="section-meta">${esc(plural(downloads.length, 'download'))}</span>
            <div class="section-actions">${downloadControls}</div>
          </div>
          <div class="library-downloads">${downloads.map(renderLibraryDownloadCard).join('')}</div>
        </section>`
    }

    if (library.length > 0) {
      const groups = sortLibraryGroups(groupLibrary(filteredLibrary), state.libraryView.sort)
      if (groups.length > 0) {
        const totalSize = filteredLibrary.reduce((sum, entry) => sum + (entry.size || 0), 0)
        html += `
          <section class="library-section">
            <div class="section-head">
              <h2>Saved</h2>
              <span class="section-meta">${esc(plural(groups.length, 'title'))} · ${esc(plural(filteredLibrary.length, 'file'))} · ${esc(formatBytes(totalSize))}</span>
            </div>
            <div class="library-grid">${groups.map(renderLibraryGroup).join('')}</div>
          </section>`
      } else {
        html += `
          <div class="library-empty is-compact">
            <span class="empty-art">${icon('search')}</span>
            <h2>No matches</h2>
            <p>Try a different search or clear the filters.</p>
            <button class="btn btn-secondary" type="button" data-action="library-clear-filters">Clear filters</button>
          </div>`
      }
    } else if (downloads.length > 0) {
      html += `
        <div class="library-empty is-compact">
          <span class="empty-art">${icon('library')}</span>
          <h2>Nothing saved yet</h2>
          <p>Finished downloads will appear here, ready to play offline.</p>
        </div>`
    } else {
      html += `
        <div class="library-empty">
          <span class="empty-art">${icon('library')}</span>
          <h2>Your Library is empty</h2>
          <p>Stream a video you like, then choose <strong>Save for later</strong> or <strong>Download</strong>. It will wait for you here, even offline.</p>
          <button class="btn btn-primary" type="button" data-action="nav-discover">${icon('play')}Find something to stream</button>
        </div>`
    }

    updateListHtml(els.libraryBody, html)
  }

  function renderContinueCard ({ entry, resume }) {
    const tag = episodeTag(entry)
    const duration = Number.isFinite(entry.duration) && entry.duration > 0 ? entry.duration : 0
    const percent = duration > 0 ? Math.round(clamp01(resume / duration) * 100) : 0
    const remaining = duration > 0 ? `${formatDuration(Math.max(0, duration - resume))} left` : 'In progress'
    const title = entry.title || entry.fileName
    const posterUrl = entry.posterUrl || entry.thumbUrl
    const poster = posterUrl
      ? `<img class="continue-poster" data-poster src="${esc(posterUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : icon(entry.mediaType === 'video' ? 'film' : 'file', 'continue-icon')
    const progressBar = duration > 0
      ? `<span class="continue-progress" role="progressbar" aria-label="Playback progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width: ${percent}%"></span></span>`
      : ''
    return `
      <article class="continue-card" style="--hue: ${hueOf(`${entry.infoHash}:${entry.fileIndex}`)}">
        <button class="continue-cover" type="button" data-action="play-local" data-id="${esc(entry.id)}" aria-label="Resume ${esc(title)}">
          ${poster}
          <span class="continue-play">${icon('play')}</span>
          ${progressBar}
        </button>
        <div class="continue-info">
          <div class="continue-title" title="${esc(entry.fileName)}">${esc(title)}</div>
          <div class="continue-meta">${tag ? `<span class="continue-tag">${esc(tag)}</span>` : ''}<span>${esc(remaining)}</span></div>
          <div class="continue-actions">
            <button class="btn btn-primary btn-sm" type="button" data-action="play-local" data-id="${esc(entry.id)}">${icon('play')}Resume</button>
            <button class="btn btn-quiet btn-sm" type="button" data-action="play-local" data-id="${esc(entry.id)}" data-restart="1">Start over</button>
          </div>
        </div>
      </article>`
  }

  function renderLibraryDownloadCard (torrent) {
    const download = torrent.download
    const percent = Math.round(clamp01(download.progress) * 100)
    const title = download.title || torrent.name

    const status = torrent.status === 'error' || download.status === 'error'
      ? 'error'
      : !torrent.ready
        ? (torrent.status === 'error' ? 'error' : 'loading')
        : download.status

    const label = status === 'loading'
      ? 'Preparing'
      : status === 'queued'
        ? 'Queued'
        : status === 'paused'
          ? 'Paused'
          : status === 'error'
            ? 'Failed'
            : percent >= 100
              ? 'Finishing'
              : 'Downloading'

    const pillClass = status === 'paused' || status === 'queued'
      ? 'is-paused'
      : status === 'error'
        ? 'is-error'
        : status === 'loading'
          ? 'is-ready'
          : 'is-downloading'

    let statsText
    if (status === 'downloading') {
      const bits = [formatSpeed(download.speed)]
      if (download.etaMs != null) bits.push(`${formatEta(download.etaMs)} left`)
      statsText = bits.join(' · ')
    } else if (status === 'queued') {
      statsText = `Waiting for a free slot${download.queuePosition ? ` · #${download.queuePosition}${download.queueLength ? ` of ${download.queueLength}` : ''}` : ''}`
    } else if (status === 'paused') {
      statsText = `${formatBytes(download.downloadedBytes)} of ${formatBytes(download.totalLength)} · Paused`
    } else if (status === 'error') {
      statsText = torrent.error || 'Download failed'
    } else if (status === 'loading') {
      statsText = 'Checking saved data and finding peers…'
    } else {
      statsText = `${formatBytes(download.downloadedBytes)} of ${formatBytes(download.totalLength)}`
    }

    const buttons = []
    if (torrent.ready && status === 'paused') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="resume-download" data-hash="${esc(torrent.infoHash)}">${icon('play')}Resume</button>`)
    } else if (torrent.ready && (status === 'downloading' || status === 'queued')) {
      buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="pause-download" data-hash="${esc(torrent.infoHash)}">${icon('pause')}Pause</button>`)
    } else if (torrent.ready && status === 'error') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="retry-download" data-hash="${esc(torrent.infoHash)}">${icon('retry')}Retry</button>`)
    }
    buttons.push(...queueMoveButtons(torrent, status))
    buttons.push(peerRetryButton(torrent))
    buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="goto-torrent" data-hash="${esc(torrent.infoHash)}">View</button>`)
    buttons.push(`<button class="icon-btn danger-hover" type="button" data-action="remove-torrent" data-hash="${esc(torrent.infoHash)}" title="Cancel download" aria-label="Cancel download">${icon('trash')}</button>`)

    const metaParts = [plural(download.fileCount, 'file')]
    if (download.totalLength > 0) metaParts.push(`${formatBytes(download.totalLength)} total`)

    return `
      <article class="dl-card" data-hash="${esc(torrent.infoHash)}">
        <div class="dl-card-art" style="--hue: ${hueOf(torrent.infoHash)}">${icon('film')}</div>
        <div class="dl-card-body">
          <div class="dl-card-top">
            <strong class="dl-card-title" title="${esc(title)}">${esc(title)}</strong>
            <span class="status-pill ${pillClass}"><span class="pill-dot"></span>${esc(label)}</span>
          </div>
          <div class="dl-card-meta">${metaParts.map((part) => `<span>${esc(part)}</span>`).join('')}</div>
          <div class="progress" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width: ${percent}%"></span></div>
          <div class="dl-card-foot">
            <span class="dl-card-stats" title="${esc(statsText)}">${esc(statsText)}${status === 'downloading' ? ` · ${peerCountMarkup(torrent)}` : ''}</span>
            <div class="dl-card-actions">${buttons.join('')}</div>
          </div>
        </div>
      </article>`
  }

  function parseEntryEpisode (entry) {
    if (entry.season != null && entry.episode != null) return { season: entry.season, episode: entry.episode }
    const match = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,2})(?=[^a-z0-9]|$)/i.exec(String(entry.fileName || ''))
    return match ? { season: Number(match[1]), episode: Number(match[2]) } : null
  }

  function titleFromFileName (name) {
    return String(name || '')
      .replace(/\.[^.]+$/, '')
      .replace(/[._]+/g, ' ')
      .replace(/\b(s\d{1,2}(?:e\d{1,2})?|e\d{1,2})\b.*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /**
   * One Library entity per movie or series. Entries with catalog metadata are
   * grouped by IMDb id; older entries fall back to their torrent (episodes) or
   * themselves.
   */
  function groupLibrary (entries) {
    const groups = new Map()

    for (const entry of entries) {
      const episode = parseEntryEpisode(entry)
      const key = entry.entityId
        ? `entity:${entry.entityId}`
        : episode
          ? `torrent:${entry.infoHash}`
          : `entry:${entry.id}`

      let group = groups.get(key)
      if (!group) {
        group = {
          key,
          title: entry.entityTitle || (episode ? titleFromFileName(entry.fileName) : entry.title),
          poster: entry.posterUrl || entry.thumbUrl || null,
          isSeries: entry.entityType === 'series' || Boolean(episode),
          entries: [],
          addedAt: entry.addedAt
        }
        groups.set(key, group)
      }

      if (entry.entityTitle) group.title = entry.entityTitle
      if (entry.posterUrl) group.poster = entry.posterUrl
      else if (!group.poster && entry.thumbUrl) group.poster = entry.thumbUrl
      if (entry.entityType === 'series') group.isSeries = true
      group.entries.push({ ...entry, season: episode?.season ?? null, episode: episode?.episode ?? null })
      if (new Date(entry.addedAt) > new Date(group.addedAt)) group.addedAt = entry.addedAt
    }

    for (const group of groups.values()) {
      group.entries.sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0))
    }
    return [...groups.values()].sort((a, b) => new Date(b.addedAt) - new Date(a.addedAt))
  }

  function renderLibraryGroup (group) {
    if (!group.isSeries) return renderLibraryCard(group.entries[0])
    return renderSeriesCard(group)
  }

  function seriesPoster (group) {
    if (!group.poster) return ''
    return `<img class="library-poster" data-poster src="${esc(group.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
  }

  function renderSeriesCard (group) {
    const expanded = state.expandedSeries.has(group.key)
    const totalSize = group.entries.reduce((sum, entry) => sum + (entry.size || 0), 0)
    const unmatchedEntry = group.entries.find((entry) => !entry.entityId)
    const matchEntry = unmatchedEntry || group.entries[0]

    return `
      <article class="library-card library-series" style="--hue: ${hueOf(group.key)}" data-series="${esc(group.key)}">
        <button class="library-cover" type="button" data-action="toggle-series" data-key="${esc(group.key)}" aria-expanded="${expanded}">
          ${icon('film', 'cover-icon')}
          ${seriesPoster(group)}
          <span class="format-badge">SERIES</span>
          <span class="cover-play">${icon('chevron-down')}${plural(group.entries.length, 'episode')}</span>
        </button>
        <div class="library-info">
          <div class="library-title" title="${esc(group.title)}">${esc(group.title)}</div>
          <div class="library-meta"><span>${esc(plural(group.entries.length, 'episode'))}</span><span>${esc(formatBytes(totalSize))}</span>${renderMatchLink(unmatchedEntry)}</div>
        </div>
        ${matchEntry ? `<div class="library-actions">${renderMatchIconButton(matchEntry)}</div>` : ''}
        <div class="series-episodes${expanded ? '' : ' hidden'}">${group.entries.map(renderSeriesEpisode).join('')}</div>
      </article>`
  }

  function renderMatchIconButton (entry) {
    if (!entry) return ''
    const busy = state.matching.has(entry.id) || state.matchingAll
    if (entry.entityId) {
      return `<button class="icon-btn match-btn" type="button" data-action="open-metadata-match" data-id="${esc(entry.id)}" title="Fix match" aria-label="Fix match for ${esc(entry.title)}"${busy ? ' disabled' : ''}>${icon('search')}</button>`
    }
    return `<button class="icon-btn match-btn${busy ? ' is-busy' : ''}" type="button" data-action="match-library" data-id="${esc(entry.id)}" title="Match metadata" aria-label="Match metadata for ${esc(entry.title)}"${busy ? ' disabled' : ''}>${icon(busy ? 'retry' : 'sparkles')}</button>`
  }

  function renderMatchLink (entry) {
    if (!entry || entry.entityId) return ''
    const busy = state.matching.has(entry.id) || state.matchingAll
    return `<button class="match-link${busy ? ' is-busy' : ''}" type="button" data-action="match-library" data-id="${esc(entry.id)}"${busy ? ' disabled' : ''}>${icon(busy ? 'retry' : 'sparkles')}${busy ? 'Matching…' : 'Match'}</button>`
  }

  function renderSeriesEpisode (entry) {
    const tag = entry.season != null
      ? `S${String(entry.season).padStart(2, '0')}E${String(entry.episode).padStart(2, '0')}`
      : extOf(entry.fileName) || 'FILE'
    const playable = Boolean(entry.canPlay && entry.url)
    return `
      <div class="series-episode">
        <span class="episode-num">${esc(tag)}</span>
        <span class="episode-name" title="${esc(entry.fileName)}">${esc(entry.title)}</span>
        <span class="episode-date">${esc(formatBytes(entry.size))}</span>
        <div class="series-episode-actions">
          ${playable
            ? `<button class="btn btn-quiet btn-sm" type="button" data-action="play-local" data-id="${esc(entry.id)}">${icon('play')}Play</button>`
            : '<span class="saved-state">No playable format</span>'}
          ${renderMatchIconButton(entry)}
          <button class="icon-btn" type="button" data-action="show-in-folder" data-id="${esc(entry.id)}" title="Show in folder" aria-label="Show ${esc(entry.title)} in folder">${icon('folder')}</button>
          <button class="icon-btn danger-hover" type="button" data-action="ask-delete-library" data-id="${esc(entry.id)}" title="Delete episode" aria-label="Delete ${esc(entry.title)}">${icon('trash')}</button>
        </div>
      </div>`
  }

  function renderLibraryCard (entry) {
    const playable = Boolean(entry.canPlay && entry.url)
    const coverIcon = entry.mediaType === 'video' ? 'film' : 'file'
    const posterUrl = entry.posterUrl || entry.thumbUrl
    const poster = posterUrl
      ? `<img class="library-poster" data-poster src="${esc(posterUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
      : ''
    const coverContent = `${icon(coverIcon, 'cover-icon')}${poster}<span class="format-badge">${esc(extOf(entry.fileName) || 'FILE')}</span>${playable ? `<span class="cover-play">${icon('play')}Play</span>` : ''}`
    const cover = playable
      ? `<button class="library-cover" type="button" data-action="play-local" data-id="${esc(entry.id)}" aria-label="Play ${esc(entry.title)}">${coverContent}</button>`
      : `<div class="library-cover is-static" title="This file cannot play in the built-in player">${coverContent}</div>`

    return `
      <article class="library-card" style="--hue: ${hueOf(`${entry.infoHash}:${entry.fileIndex}`)}">
        ${cover}
        <div class="library-info">
          <div class="library-title" title="${esc(entry.fileName)}">${esc(entry.title)}</div>
          <div class="library-meta"><span>${esc(formatBytes(entry.size))}</span><span>${esc(formatDate(entry.addedAt))}</span>${renderMatchLink(entry)}</div>
        </div>
        <div class="library-actions">
          ${renderMatchIconButton(entry)}
          <button class="icon-btn" type="button" data-action="show-in-folder" data-id="${esc(entry.id)}" title="Show in folder" aria-label="Show ${esc(entry.title)} in folder">${icon('folder')}</button>
          <button class="icon-btn library-del" type="button" data-action="ask-delete-library" data-id="${esc(entry.id)}" title="Delete from Library" aria-label="Delete ${esc(entry.title)}">${icon('trash')}</button>
        </div>
      </article>`
  }

  // ------------------------------------------------------------- local watch

  function playLocal (id, { restart = false } = {}) {
    const entry = findEntry(id)
    if (!entry) {
      showToast('This video is no longer in your Library.', 'error')
      return
    }
    if (!entry.url || !entry.canPlay) {
      showToast('This file cannot play in the built-in player. The file may use an unsupported format.', 'error')
      return
    }
    clearNextUp('local')
    if (state.localPlayback && state.localPlayback.id !== entry.id) {
      savePlaybackProgress('local', { force: true })
    }
    if (state.localPlayback?.id === entry.id && state.loadedLocalId === entry.id) {
      if (restart) restartLocalPlayback()
      setView('watch')
      return
    }
    state.localPlayback = { id: entry.id, restart, audios: [], audioIndex: 0, mediaInfo: null }
    setView('watch')
  }

  function restartLocalPlayback () {
    clearNextUp('local')
    if (!state.localPlayback?.id) return
    const entry = findEntry(state.localPlayback.id)
    if (!entry) return
    if (state.loadedLocalId === entry.id) {
      clearPlaybackProgress('local')
      if (androidPlayerActive('local')) {
        state.androidPlayer.position = 0
        state.androidPlayer.ended = false
        api.androidPlayer.seek(0).catch(() => {})
        api.androidPlayer.play().catch(() => {})
        return
      }
      try { els.localVideo.currentTime = 0 } catch {}
      const playPromise = els.localVideo.play()
      if (playPromise?.catch) playPromise.catch(() => {})
      return
    }
    playLocal(entry.id, { restart: true })
  }

  function closeLocalPlayback ({ release = false } = {}) {
    if (state.localPlayback) savePlaybackProgress('local', { force: true })
    if (release) androidPlayerStop('local')
    exitPictureInPicture(els.localVideo)
    pauseVideo(els.localVideo)
    if (release) {
      if (state.mse.video === els.localVideo) mseStop()
      if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)
      els.localVideo.removeAttribute('src')
      els.localVideo.load()
      state.loadedLocalId = null
      state.localPlayback = null
      resetProgressTracking('local')
      clearNextUp('local')
      resetSubtitles('local')
      els.localAudioGroup.classList.add('hidden')
      els.localAudioSelect.innerHTML = ''
      state.localAudioTracksKey = null
      setLocalLoader('hidden')
    }
  }

  function setLocalLoader (mode, title = '', sub = '') {
    state.localLoaderMode = mode
    const loader = els.localLoader
    if (mode === 'hidden') {
      loader.classList.add('hidden')
      loader.classList.remove('is-error')
      return
    }
    loader.classList.remove('hidden')
    loader.classList.toggle('is-error', mode === 'error')
    els.localSpinner.classList.toggle('hidden', mode === 'error')
    els.localLoaderTitle.textContent = title || (mode === 'error' ? 'Playback failed' : 'Opening video…')
    els.localLoaderSub.textContent = sub || ''
  }

  function localMediaUrl (entry, audioIndex = 0) {
    if (!entry?.url) return ''
    if (!audioIndex) return entry.url
    try {
      const url = new URL(entry.url)
      url.searchParams.set('audio', String(audioIndex))
      return url.toString()
    } catch {
      return entry.url
    }
  }

  function startLocalMedia (entry, playback, info, { startTime = 0, autoplay = true } = {}) {
    const video = els.localVideo
    const mediaUrl = localMediaUrl(entry, playback.audioIndex || 0)
    if (androidPlayerAvailable()) {
      androidPlayerLoad('local', { url: mediaUrl, duration: playback.duration }, { startTime, autoplay })
      setLocalLoader('hidden')
      return
    }
    if (info?.transcode && playback.duration && typeof window.MediaSource === 'function') {
      mseStart({ url: mediaUrl, duration: playback.duration }, { video, startTime, autoplay })
    } else {
      mseFallback({ url: mediaUrl }, autoplay, video, startTime)
    }
  }

  function loadLocalVideo (entry) {
    state.loadedLocalId = entry.id
    const video = els.localVideo
    exitPictureInPicture(video)
    if (state.mse.active && state.mse.video !== video) {
      mseStop()
      state.loadedStreamKey = null
    }
    resetProgressTracking('local')
    clearNextUp('local')
    pauseVideo(video)
    video.removeAttribute('src')
    video.load()
    applyPlaybackRate(video)
    setLocalLoader('loading', 'Opening video…', 'Loading from your disk.')
    setSubtitleTarget('local', { kind: 'library', id: entry.id }, entry.fileName, entry.entityId ? { imdbId: entry.entityId, imdbType: entry.entityType } : {})
    const playback = state.localPlayback
    const start = (info) => {
      if (state.localPlayback !== playback) return
      playback.duration = info?.duration || entry.duration || null
      playback.audios = Array.isArray(info?.audios) ? info.audios : []
      playback.audioIndex = Number.isInteger(info?.audioIndex) ? info.audioIndex : 0
      playback.mediaInfo = info || null
      if (state.mediaInfo?.target === 'local') renderMediaInfoModal()
      const restart = Boolean(playback.restart)
      playback.restart = false
      const savedPosition = restart ? 0 : (Number.isFinite(info?.progress) ? info.progress : entry.progress)
      const resume = resumeTimeFor(savedPosition, playback.duration)
      if (restart) {
        invoke('setPlaybackProgress', { kind: 'library', id: entry.id }, 0, playback.duration || 0, true).catch(() => {})
      }
      if (resume > 0) showToast(`Resuming from ${formatDuration(resume)}`)
      if (playback.duration) {
        updateRemaining(video, els.localRemaining, playback.duration)
        updateWatchMeta(entry)
      }
      renderLocalAudioTracks()
      startLocalMedia(entry, playback, info, { startTime: resume, autoplay: true })
    }
    invoke('getLibraryMediaInfo', entry.id).then(start).catch(() => start(null))
  }

  function updateWatchMeta (entry) {
    const parts = []
    const ext = extOf(entry.fileName)
    if (ext) parts.push(ext)
    parts.push(formatBytes(entry.size))
    const added = formatDate(entry.addedAt)
    if (added) parts.push(added)
    const duration = formatDuration(state.localPlayback?.duration || els.localVideo.duration)
    if (duration) parts.push(duration)
    setTextIfChanged(els.watchMeta, parts.join(' · '))
  }

  function renderWatchView () {
    if (!state.localPlayback) {
      setView('library')
      return
    }

    const entry = findEntry(state.localPlayback.id)
    if (!entry || !entry.canPlay || !entry.url) {
      closeLocalPlayback({ release: true })
      setView('library')
      return
    }

    if (state.loadedLocalId !== entry.id) {
      loadLocalVideo(entry)
    }

    setTextIfChanged(els.watchTitle, entry.title)
    if (els.watchTitle.title !== entry.fileName) els.watchTitle.title = entry.fileName
    updateWatchMeta(entry)
    renderLocalAudioTracks()
    if (androidPlayerActive('local')) scheduleAndroidPlayerRect()
    const next = nextUpDescriptor('local')
    if (els.watchNextButton) {
      els.watchNextButton.classList.toggle('hidden', !next)
      els.watchNextButton.title = next ? `Play ${next.title}` : ''
    }
  }

  function reconcileLocal (snapshot) {
    if (!state.localPlayback) return
    const entry = snapshot.library.find((item) => item.id === state.localPlayback.id)
    if (entry && entry.canPlay && entry.url) return
    closeLocalPlayback({ release: true })
    if (state.view === 'watch') setView('library')
  }

  // ---------------------------------------------------------------- addons



  function addonsAvailable () {
    return typeof api?.listAddons === 'function'
  }

  function addonSettingsFor (id) {
    const record = state.addons.active.get(id)
    const item = state.addons.items.find((addon) => addon.id === id)
    const schema = Array.isArray(item?.settings)
      ? item.settings
      : Array.isArray(record?.manifest?.settings)
        ? record.manifest.settings
        : []
    const saved = state.settings.addonSettings?.[id]
    const values = {}
    for (const setting of schema) {
      if (!setting || !setting.key) continue
      const hasSaved = saved && typeof saved === 'object' && Object.prototype.hasOwnProperty.call(saved, setting.key)
      const value = hasSaved ? saved[setting.key] : setting.default
      if (value !== undefined) values[setting.key] = value
    }
    if (saved && typeof saved === 'object') {
      for (const [key, value] of Object.entries(saved)) {
        if (!(key in values)) values[key] = value
      }
    }
    return values
  }

  function addonSettingsSummary (item) {
    const schema = Array.isArray(item?.settings) ? item.settings : []
    if (!schema.length) return ''
    const values = addonSettingsFor(item.id)
    const parts = []
    for (const setting of schema) {
      if (!setting || !setting.key) continue
      const value = values[setting.key]
      if (setting.type === 'select') {
        const option = (setting.options || []).find((candidate) => String(candidate.value) === String(value))
        if (option) parts.push(`${setting.label}: ${option.label}`)
      } else if (setting.type === 'toggle' && value) {
        parts.push(`${setting.label}: On`)
      }
    }
    return parts.join(' · ')
  }

  function openAddonSettingsModal (item) {
    const schema = Array.isArray(item?.settings) ? item.settings : []
    if (!schema.length) return
    const values = addonSettingsFor(item.id)
    const fields = schema.map((setting) => {
      if (!setting || !setting.key) return ''
      const id = `addon-setting-${item.id}-${setting.key}`
      const value = values[setting.key]
      const description = setting.description ? `<span class="settings-detail">${esc(setting.description)}</span>` : ''
      if (setting.type === 'toggle') {
        return `
          <label class="addon-setting-row" for="${esc(id)}">
            <span class="addon-setting-copy"><strong>${esc(setting.label)}</strong>${description}</span>
            <span class="switch">
              <input id="${esc(id)}" type="checkbox" data-addon-setting="${esc(setting.key)}" ${value ? 'checked' : ''}>
              <span class="switch-track" aria-hidden="true"></span>
            </span>
          </label>`
      }
      if (setting.type === 'select') {
        const options = (setting.options || []).map((option) => `<option value="${esc(option.value)}" ${String(option.value) === String(value) ? 'selected' : ''}>${esc(option.label)}</option>`).join('')
        return `
          <label class="addon-setting-row" for="${esc(id)}">
            <span class="addon-setting-copy"><strong>${esc(setting.label)}</strong>${description}</span>
            <select class="settings-select" id="${esc(id)}" data-addon-setting="${esc(setting.key)}">${options}</select>
          </label>`
      }
      return `
        <label class="addon-setting-row" for="${esc(id)}">
          <span class="addon-setting-copy"><strong>${esc(setting.label)}</strong>${description}</span>
          <input class="addon-setting-input" id="${esc(id)}" type="text" data-addon-setting="${esc(setting.key)}" value="${esc(String(value ?? ''))}">
        </label>`
    }).join('')
    state.modal = {
      title: `${item.name} settings`,
      confirmLabel: 'Save',
      busy: false,
      onConfirm: async () => {
        const next = {}
        for (const input of els.modalRoot.querySelectorAll('[data-addon-setting]')) {
          const key = input.dataset.addonSetting
          const setting = schema.find((candidate) => candidate.key === key)
          if (!setting) continue
          next[key] = setting.type === 'toggle' ? Boolean(input.checked) : input.value
        }
        const addonSettings = { ...(state.settings.addonSettings || {}), [item.id]: next }
        const result = await invoke('setAppSettings', { addonSettings })
        state.settings.addonSettings = result?.addonSettings && typeof result.addonSettings === 'object' ? result.addonSettings : addonSettings
        refreshSubtitleTranslation({ clearCache: true })
        renderSettingsView()
        showToast('Addon settings saved.', 'success')
      }
    }
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal addon-settings-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('settings')}</div>
          <h2 id="modal-title">${esc(item.name)} settings</h2>
          <div class="addon-settings-form">${fields}</div>
          <div class="modal-actions">
            ${schema.some((setting) => setting.key === 'targetLanguage') ? '<button class="btn btn-quiet btn-sm modal-clear-cache" type="button" data-action="clear-translation-cache">Clear cache</button>' : ''}
            <button class="btn btn-secondary" type="button" data-action="modal-cancel">Cancel</button>
            <button class="btn btn-primary" type="button" data-action="modal-confirm">Save</button>
          </div>
        </div>
      </div>`
    requestAnimationFrame(() => {
      els.modalRoot.querySelector('[data-action="modal-confirm"]')?.focus()
    })
  }

  function autoTranslateEnabled () {
    for (const record of state.addons.active.values()) {
      if (!record.ready || !record.hooks.has('subtitle:transform')) continue
      if (addonSettingsFor(record.id).autoTranslate) return true
    }
    return false
  }

  function activeTranslationTargetLanguage () {
    for (const record of state.addons.active.values()) {
      if (!record.ready || !record.hooks.has('subtitle:transform')) continue
      const target = addonSettingsFor(record.id).targetLanguage
      if (typeof target === 'string' && target) return target
    }
    return ''
  }

  const TRANSLATION_CACHE_PREFIX = 'streami-translation-cache:'
  const TRANSLATION_CACHE_LIMIT = 2000

  function translationCacheKey (addonId, sourceLanguage, targetLanguage, version = '') {
    return `${TRANSLATION_CACHE_PREFIX}${addonId}${version ? `@${version}` : ''}:${sourceLanguage || 'auto'}:${targetLanguage || 'my'}`
  }

  function loadTranslationCache (key) {
    try {
      const raw = localStorage.getItem(key)
      if (!raw) return {}
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  function saveTranslationCache (key, cache) {
    try {
      const entries = Object.entries(cache)
      if (entries.length > TRANSLATION_CACHE_LIMIT) {
        localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries.slice(-TRANSLATION_CACHE_LIMIT))))
      } else {
        localStorage.setItem(key, JSON.stringify(cache))
      }
    } catch {}
  }

  async function loadAddons () {
    const addons = state.addons
    if (!addonsAvailable()) {
      addons.items = []
      addons.loaded = true
      addons.loading = false
      addons.error = null
      return
    }
    addons.loading = true
    addons.error = null
    renderSettingsView()
    try {
      const items = await invoke('listAddons')
      addons.items = Array.isArray(items) ? items : []
      addons.loaded = true
      await syncActiveAddons()
    } catch (error) {
      addons.error = error?.message || 'Could not load addons.'
    } finally {
      addons.loading = false
      renderSettingsView()
    }
  }

  async function syncActiveAddons () {
    const addons = state.addons
    if (addons.syncing) return addons.syncing
    addons.syncing = (async () => {
      let changed = false
      const wanted = new Map()
      for (const item of addons.items) {
        if (item.enabled) wanted.set(item.id, item)
      }
      for (const [id, record] of [...addons.active]) {
        if (!wanted.has(id)) {
          try { record.cleanup?.() } catch {}
          addons.active.delete(id)
          changed = true
        }
      }
      for (const [id, item] of wanted) {
        if (addons.active.has(id)) continue
        try {
          const record = await createAddonFrame(item)
          if (!wanted.has(id)) {
            record.cleanup?.()
            continue
          }
          addons.active.set(id, record)
          changed = true
        } catch (error) {
          console.warn('[streami] addon failed to load', id, error)
          showToast(`${item.name || id}: ${error?.message || 'Addon failed to load.'}`, 'error')
        }
      }
      if (changed) refreshSubtitleTranslation()
    })().finally(() => {
      addons.syncing = null
    })
    return addons.syncing
  }

  async function createAddonFrame (item) {
    const pkg = await invoke('readAddon', item.id)
    const mediaBase = state.snapshot?.app?.mediaBase
    if (!mediaBase) throw new Error('The addon host is not ready.')
    const iframe = document.createElement('iframe')
    iframe.className = 'addon-frame'
    iframe.setAttribute('sandbox', 'allow-scripts')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.setAttribute('tabindex', '-1')
    iframe.src = `${mediaBase}/addon/${encodeURIComponent(item.id)}/bootstrap.html`
    const record = {
      id: item.id,
      name: item.name || pkg.name || item.id,
      iframe,
      ready: false,
      hooks: new Set(Array.isArray(pkg.hooks) ? pkg.hooks : []),
      manifest: pkg,
      pending: new Map(),
      nextId: 1,
      cleanup: null
    }
    return new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        window.removeEventListener('message', onMessage)
        if (record.cleanup) {
          const fn = record.cleanup
          record.cleanup = null
          fn()
        }
      }
      const fail = (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const succeed = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(record)
      }
      const onMessage = (event) => {
        if (event.source !== iframe.contentWindow) return
        const msg = event.data
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'ready') {
          record.ready = true
          succeed()
        } else if (msg.type === 'init-error') {
          fail(new Error(msg.message || 'Addon failed to start.'))
        } else if (msg.type === 'result' || msg.type === 'error') {
          const pending = record.pending.get(msg.requestId)
          if (!pending) return
          record.pending.delete(msg.requestId)
          if (msg.type === 'error') pending.reject(new Error(msg.message || 'Addon failed.'))
          else pending.resolve(msg.cues)
        } else if (msg.type === 'fetch') {
          handleAddonFetch(record, msg).catch((error) => {
            if (iframe.contentWindow) {
              iframe.contentWindow.postMessage({
                type: 'fetch-result',
                requestId: msg.requestId,
                ok: false,
                error: error?.message || String(error)
              }, '*')
            }
          })
        }
      }
      window.addEventListener('message', onMessage)
      record.cleanup = () => {
        window.removeEventListener('message', onMessage)
        for (const pending of record.pending.values()) pending.reject(new Error('Addon stopped.'))
        record.pending.clear()
        iframe.remove()
      }
      timer = setTimeout(() => fail(new Error(`Addon ${record.name} did not start.`)), 10000)
      document.body.appendChild(iframe)
    })
  }

  async function handleAddonFetch (record, msg) {
    const options = msg.options || {}
    try {
      const result = await invoke('addonFetch', record.id, msg.url, options.method || 'GET', options.headers || {}, options.body == null ? null : String(options.body))
      record.iframe.contentWindow?.postMessage({
        type: 'fetch-result',
        requestId: msg.requestId,
        ok: true,
        status: Number(result?.status) || 0,
        body: typeof result?.body === 'string' ? result.body : ''
      }, '*')
    } catch (error) {
      record.iframe.contentWindow?.postMessage({
        type: 'fetch-result',
        requestId: msg.requestId,
        ok: false,
        error: error?.message || 'Addon request failed.'
      }, '*')
    }
  }

  function hasSubtitleTransformAddon () {
    for (const record of state.addons.active.values()) {
      if (record.ready && record.hooks.has('subtitle:transform')) return true
    }
    return false
  }

  function sendAddonTransform (record, cues, context) {
    return new Promise((resolve, reject) => {
      const requestId = record.nextId++
      const timer = setTimeout(() => {
        record.pending.delete(requestId)
        reject(new Error('The addon took too long to answer.'))
      }, 30000)
      record.pending.set(requestId, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        }
      })
      record.iframe.contentWindow.postMessage({ type: 'transform', requestId, cues, context: context || {} }, '*')
    })
  }

  async function runSubtitleTransform (cues, context) {
    const records = Array.from(state.addons.active.values()).filter((record) => record.ready && record.hooks.has('subtitle:transform'))
    if (!records.length || !cues.length) return cues
    let current = cues
    for (const record of records) {
      const settings = addonSettingsFor(record.id)
      const targetLanguage = typeof settings.targetLanguage === 'string' && settings.targetLanguage ? settings.targetLanguage : ''
      const sourceLanguage = typeof settings.sourceLanguage === 'string' && settings.sourceLanguage
        ? settings.sourceLanguage
        : (context?.sourceLanguage || 'auto')
      const cacheKey = targetLanguage
        ? translationCacheKey(record.id, sourceLanguage, targetLanguage, record.manifest?.version || '')
        : ''
      const cache = cacheKey ? loadTranslationCache(cacheKey) : null
      const cached = new Map()
      let payload = current
      if (cache) {
        payload = []
        for (const cue of current) {
          const text = String(cue.text || '').trim()
          if (text && typeof cache[text] === 'string' && cache[text]) {
            cached.set(cue.index, cache[text])
          } else {
            payload.push(cue)
          }
        }
      }
      let transformed = []
      if (payload.length) {
        const result = await sendAddonTransform(record, payload, {
          ...context,
          sourceLanguage,
          targetLanguage: targetLanguage || context?.targetLanguage || null,
          settings
        })
        if (Array.isArray(result)) transformed = result
      }
      const byIndex = new Map()
      for (const item of transformed) {
        if (item && typeof item.index === 'number') byIndex.set(item.index, item)
      }
      if (cache && transformed.length) {
        for (const item of transformed) {
          if (!item || typeof item.index !== 'number') continue
          const original = current.find((cue) => cue.index === item.index)
          const sourceText = original ? String(original.text || '').trim() : ''
          if (sourceText && typeof item.text === 'string' && item.text.trim()) {
            cache[sourceText] = item.text
          }
        }
        saveTranslationCache(cacheKey, cache)
      }
      current = current.map((cue) => {
        if (cached.has(cue.index)) return { ...cue, text: cached.get(cue.index) }
        const item = byIndex.get(cue.index)
        return item ? { ...cue, text: item.text } : cue
      })
    }
    return current
  }

  function refreshSubtitleTranslation ({ clearCache = false } = {}) {
    for (const key of ['stream', 'local']) {
      const entry = state.subtitles[key]
      if (!entry) continue
      if (clearCache) {
        for (const cue of entry.cues) delete cue.translated
      }
      renderSubtitleBar(key)
      if (!entry.cues.length) continue
      entry.translationGeneration = (entry.translationGeneration || 0) + 1
      entry.translationRequested = new Set()
      entry.translationInFlight = false
      entry.translationFailedAt = 0
      entry.translationErrorShown = false
      updateSubtitleOverlay(key)
    }
  }

  function requestSubtitleTranslations (key) {
    const entry = state.subtitles[key]
    if (!entry || !entry.cues.length || !entry.translate || !hasSubtitleTransformAddon()) return
    if (entry.translationInFlight) return
    if (Date.now() - (entry.translationFailedAt || 0) < 5000) return
    const video = subtitleVideo(key)
    const time = Math.max(0, (video?.currentTime || 0) - subtitleSync(key))
    let startIndex = entry.cues.findIndex((cue) => cue.start <= time && time <= cue.end)
    if (startIndex < 0) startIndex = entry.cues.findIndex((cue) => cue.start > time)
    if (startIndex < 0) return
    const batch = []
    let chars = 0
    for (let index = startIndex; index < entry.cues.length && batch.length < 24; index++) {
      const cue = entry.cues[index]
      if (cue.start > time + 60) break
      if (cue.translated) continue
      if (entry.translationRequested.has(index)) continue
      const text = cue.text || ''
      if (!text.trim()) continue
      if (batch.length && chars + text.length > 3500) break
      batch.push({ index, start: cue.start, end: cue.end, text })
      chars += text.length
    }
    if (!batch.length) return
    for (const cue of batch) entry.translationRequested.add(cue.index)
    entry.translationInFlight = true
    const generation = entry.translationGeneration
    const context = {
      sourceLanguage: entry.activeLanguage || null,
      targetLanguage: null,
      mediaTitle: state.activeStream?.title || state.activeStream?.name || state.localPlayback?.title || ''
    }
    runSubtitleTransform(batch, context).then((result) => {
      if (entry.translationGeneration !== generation) return
      let changed = false
      if (Array.isArray(result)) {
        for (const item of result) {
          if (!item || typeof item.index !== 'number') continue
          const cue = entry.cues[item.index]
          if (!cue) continue
          if (typeof item.text === 'string' && item.text.trim()) {
            cue.translated = item.text
            changed = true
          }
        }
      }
      for (const cue of batch) entry.translationRequested.delete(cue.index)
      entry.translationInFlight = false
      if (changed) {
        updateSubtitleExportButton(key)
        updateSubtitleOverlay(key)
      } else {
        entry.translationFailedAt = Date.now()
      }
    }).catch((error) => {
      if (entry.translationGeneration !== generation) return
      for (const cue of batch) entry.translationRequested.delete(cue.index)
      entry.translationInFlight = false
      entry.translationFailedAt = Date.now()
      if (!entry.translationErrorShown) {
        entry.translationErrorShown = true
        showToast(error?.message || 'Subtitle translation failed.', 'error')
      }
    })
  }

  // -------------------------------------------------------------- subtitles

  function subtitleVideo (key) {
    return key === 'stream' ? els.streamVideo : els.localVideo
  }

  function subtitleSelect (key) {
    return key === 'stream' ? els.streamSubtitleSelect : els.localSubtitleSelect
  }

  function renderSubtitleBar (key) {
    const select = subtitleSelect(key)
    if (!select) return
    const entry = state.subtitles[key]
    const options = ['<option value="off">Off</option>']

    if (entry.tracks.length) {
      options.push(`<optgroup label="In this file">${entry.tracks.map((track) => `<option value="${esc(track.id)}">${esc(track.label)}</option>`).join('')}</optgroup>`)
    }
    if (androidPlayerActive(key) && state.androidPlayer.subtitleTracks.length) {
      options.push(`<optgroup label="Embedded">${state.androidPlayer.subtitleTracks.map((track) => `<option value="native:${track.index}">${esc(track.label || `Subtitle ${track.index + 1}`)}</option>`).join('')}</optgroup>`)
    }
    if (entry.error) {
      options.push(`<optgroup label="In this file"><option value="off" disabled>${esc(entry.error)}</option></optgroup>`)
    }
    if (entry.onlineLoading) {
      options.push('<optgroup label="Online"><option value="off" disabled>Searching online subtitles…</option></optgroup>')
    } else if (entry.online.length) {
      const label = entry.onlineLabel ? `Online · ${entry.onlineLabel}` : 'Online'
      options.push(`<optgroup label="${esc(label)}">${entry.online.map((track) => `<option value="${esc(track.id)}">${esc(track.label)}</option>`).join('')}</optgroup>`)
    } else if (entry.onlineError) {
      options.push(`<optgroup label="Online"><option value="off" disabled>${esc(entry.onlineError)}</option></optgroup>`)
    }

    if (!androidPlayerAvailable()) {
      options.push('<option value="__search__">Search online subtitles…</option>')
      options.push('<option value="__open__">Open subtitle file…</option>')
    }

    select.innerHTML = options.join('')
    select.value = entry.activeId || 'off'
    if (!select.value) select.value = 'off'
    select.disabled = entry.loading

    const save = key === 'stream' ? els.streamSubtitleSave : els.localSubtitleSave
    if (save) save.disabled = !entry.activeVtt
    const translate = key === 'stream' ? els.streamSubtitleTranslate : els.localSubtitleTranslate
    if (translate) {
      const available = hasSubtitleTransformAddon()
      translate.classList.toggle('hidden', !available)
      translate.disabled = !(available && entry.activeVtt)
      translate.classList.toggle('is-active', Boolean(entry.translate))
      translate.setAttribute('aria-pressed', entry.translate ? 'true' : 'false')
      const label = entry.translate ? 'Show original subtitles' : 'Translate subtitles'
      translate.title = label
      translate.setAttribute('aria-label', label)
    }
    updateSubtitleExportButton(key)
    if (key === 'stream' && els.streamDownloadSub) {
      els.streamDownloadSub.disabled = !(entry.activeVtt && entry.target)
      els.streamDownloadSub.title = entry.activeVtt
        ? 'Download the video and the selected subtitle'
        : 'Choose a subtitle to download it with the video'
    }
  }

  function updateSubtitleExportButton (key) {
    const entry = state.subtitles[key]
    const exportButton = key === 'stream' ? els.streamSubtitleExport : els.localSubtitleExport
    if (!entry || !exportButton) return
    const hasTranslated = entry.cues.some((cue) => Boolean(cue.translated))
    const show = Boolean(entry.translate && hasTranslated)
    exportButton.classList.toggle('hidden', !show)
    exportButton.disabled = !show
  }

  function subtitleTimestamp (seconds, separator) {
    const total = Math.max(0, Number(seconds) || 0)
    const whole = Math.floor(total)
    const ms = Math.min(999, Math.round((total - whole) * 1000))
    const hours = Math.floor(whole / 3600)
    const minutes = Math.floor((whole % 3600) / 60)
    const secs = whole % 60
    const pad = (value, length = 2) => String(value).padStart(length, '0')
    return `${pad(hours)}:${pad(minutes)}:${pad(secs)}${separator}${pad(ms, 3)}`
  }

  function buildVtt (cues) {
    const lines = ['WEBVTT', '']
    let index = 1
    for (const cue of cues) {
      const text = String(cue.translated || cue.text || '').trim()
      if (!text) continue
      lines.push(String(index++))
      lines.push(`${subtitleTimestamp(cue.start, '.')} --> ${subtitleTimestamp(cue.end, '.')}`)
      lines.push(text)
      lines.push('')
    }
    return lines.join('\n')
  }

  function buildSrt (cues) {
    const lines = []
    let index = 1
    for (const cue of cues) {
      const text = String(cue.translated || cue.text || '').trim()
      if (!text) continue
      lines.push(String(index++))
      lines.push(`${subtitleTimestamp(cue.start, ',')} --> ${subtitleTimestamp(cue.end, ',')}`)
      lines.push(text)
      lines.push('')
    }
    return lines.join('\n')
  }

  async function exportTranslatedSubtitle (key, format) {
    const entry = state.subtitles[key]
    if (!entry) return
    if (!entry.cues.some((cue) => Boolean(cue.translated))) {
      showToast('Translate the subtitles first.', 'info')
      return
    }
    const text = format === 'srt' ? buildSrt(entry.cues) : buildVtt(entry.cues)
    const base = String(entry.activeLabel || 'subtitle').replace(/\.[^.]+$/, '')
    const targetLanguage = activeTranslationTargetLanguage()
    const suffix = targetLanguage ? `.${targetLanguage}` : '.translated'
    try {
      const result = await invoke('saveSubtitleFile', { name: `${base}${suffix}.${format}`, text })
      if (result && !result.canceled) showToast('Translated subtitle saved.', 'success')
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  function openExportModal (key) {
    const entry = state.subtitles[key]
    if (!entry || !entry.cues.some((cue) => Boolean(cue.translated))) {
      showToast('Translate the subtitles first.', 'info')
      return
    }
    state.modal = { title: 'Export translated subtitles', busy: false, onConfirm: async () => {} }
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('download')}</div>
          <h2 id="modal-title">Export translated subtitles</h2>
          <p>Choose a format for the translated subtitle file.</p>
          <div class="modal-actions">
            <button class="btn btn-secondary" type="button" data-action="modal-cancel">Cancel</button>
            <button class="btn btn-secondary" type="button" data-action="export-translated-format" data-target="${key}" data-format="srt">SRT</button>
            <button class="btn btn-primary" type="button" data-action="export-translated-format" data-target="${key}" data-format="vtt">VTT</button>
          </div>
        </div>
      </div>`
    requestAnimationFrame(() => {
      els.modalRoot.querySelector('[data-action="export-translated-format"][data-format="vtt"]')?.focus()
    })
  }

  function clearSubtitleTrack (key) {
    const entry = state.subtitles[key]
    const video = subtitleVideo(key)
    if (entry.rafId) cancelAnimationFrame(entry.rafId)
    entry.rafId = null
    for (const track of [...video.querySelectorAll('track')]) track.remove()
    entry.cues = []
    entry.activeVtt = null
    entry.activeLabel = ''
    entry.activeLanguage = null
    entry.nativeText = ''
    entry.translate = false
    entry.translationGeneration = (entry.translationGeneration || 0) + 1
    entry.translationRequested = new Set()
    entry.translationInFlight = false
    entry.translationFailedAt = 0
    entry.translationErrorShown = false
    if (androidPlayerActive(key)) api.androidPlayer.setSubtitleText('').catch(() => {})
    const overlay = subtitleOverlay(key)
    if (overlay) overlay.textContent = ''
  }

  function resetSubtitles (key) {
    clearSubtitleTrack(key)
    Object.assign(state.subtitles[key], emptySubtitleState())
    renderSubtitleBar(key)
  }

  async function setSubtitleTarget (key, target, hint = '', onlineHints = {}) {
    resetSubtitles(key)
    const entry = state.subtitles[key]
    entry.target = target
    entry.hint = hint
    entry.onlineHints = onlineHints
    entry.loading = true
    refreshSubtitleControls()
    renderSubtitleBar(key)
    let localMatch = null
    try {
      const tracks = await invoke('listSubtitles', target)
      if (entry.target !== target) return
      entry.tracks = Array.isArray(tracks) ? tracks : []
      localMatch = localSubtitleMatch(entry)
    } catch (error) {
      if (entry.target !== target) return
      entry.error = error.message
    } finally {
      if (entry.target === target) {
        entry.loading = false
        renderSubtitleBar(key)
        if (localMatch) {
          entry.autoTried = true
          changeSubtitle(key, localMatch.id, { auto: true })
        } else {
          maybeAutoSelectSubtitle(key)
        }
      }
    }
    if (entry.target !== target || localMatch) return
    searchOnlineSubtitles(key, hint, onlineHints)
  }

  function preferredSubtitleLanguage () {
    const saved = localSetting(SUBTITLE_LANGUAGE_KEY)
    if (saved) return saved
    const raw = String(navigator.language || 'en').toLowerCase()
    return /^[a-z]{2}$/.test(raw.slice(0, 2)) ? raw.slice(0, 2) : 'en'
  }

  function applyRememberedVolume (video) {
    if (localSetting(REMEMBER_VOLUME_KEY) === 'off') return
    const saved = Number(localSetting(VOLUME_KEY))
    if (Number.isFinite(saved) && saved >= 0 && saved <= 1) {
      try { video.volume = saved } catch {}
    }
  }

  function normalizePlaybackRate (value) {
    if (value === null || value === undefined || value === '') return DEFAULT_PLAYBACK_RATE
    const rate = Number(value)
    if (!Number.isFinite(rate)) return DEFAULT_PLAYBACK_RATE
    return PLAYBACK_SPEEDS.reduce((best, candidate) =>
      Math.abs(candidate - rate) < Math.abs(best - rate) ? candidate : best, DEFAULT_PLAYBACK_RATE)
  }

  function playbackRate () {
    return normalizePlaybackRate(localSetting(PLAYBACK_RATE_KEY))
  }

  function formatPlaybackRate (rate) {
    return `${normalizePlaybackRate(rate)}x`
  }

  function applyPlaybackRate (video, rate = playbackRate()) {
    if (!video) return
    const next = normalizePlaybackRate(rate)
    try {
      video.defaultPlaybackRate = next
      video.playbackRate = next
    } catch {}
  }

  function syncPlaybackRateControls (rate = playbackRate()) {
    const value = String(normalizePlaybackRate(rate))
    for (const select of [els.streamSpeedSelect, els.localSpeedSelect]) {
      if (select && select.value !== value) select.value = value
    }
  }

  function setPlaybackRate (rate, { persist = true, notify = true } = {}) {
    const next = normalizePlaybackRate(rate)
    if (persist) setLocalSetting(PLAYBACK_RATE_KEY, String(next))
    applyPlaybackRate(els.streamVideo, next)
    applyPlaybackRate(els.localVideo, next)
    if (androidPlayerActive()) {
      state.androidPlayer.speed = next
      api.androidPlayer.setSpeed(next).catch(() => {})
    }
    syncPlaybackRateControls(next)
    if (notify) showToast(`Speed: ${formatPlaybackRate(next)}`, 'info')
  }

  function stepPlaybackRate (direction) {
    const current = playbackRate()
    const index = PLAYBACK_SPEEDS.indexOf(current)
    const nextIndex = Math.min(PLAYBACK_SPEEDS.length - 1, Math.max(0, index + direction))
    setPlaybackRate(PLAYBACK_SPEEDS[nextIndex])
  }

  async function searchOnlineSubtitles (key, hint, onlineHints = {}) {
    const entry = state.subtitles[key]
    const target = entry.target
    if (!target) return
    const generation = (entry.onlineGeneration || 0) + 1
    entry.onlineGeneration = generation
    entry.onlineLoading = true
    entry.onlineError = null
    entry.online = []
    entry.onlineDefaultId = null
    entry.onlineLabel = ''
    renderSubtitleBar(key)
    try {
      const result = await invoke('searchOnlineSubtitles', target, {
        hint,
        preferredLanguage: preferredSubtitleLanguage(),
        ...onlineHints
      })
      if (entry.target !== target || entry.onlineGeneration !== generation) return
      entry.online = Array.isArray(result?.tracks) ? result.tracks : []
      entry.onlineDefaultId = result?.defaultId || null
      entry.onlineLabel = result?.resolvedTitle || ''
      if (entry.activeId && entry.activeId.startsWith('online:')) {
        clearSubtitleTrack(key)
        entry.activeId = null
        entry.autoTried = false
      }
    } catch (error) {
      if (entry.target !== target || entry.onlineGeneration !== generation) return
      entry.onlineError = error.message
    } finally {
      if (entry.target === target && entry.onlineGeneration === generation) {
        entry.onlineLoading = false
        renderSubtitleBar(key)
        await maybeAutoSelectSubtitle(key)
      }
    }
  }

  const SUBTITLE_SEARCH_HISTORY_KEY = 'streami-subtitle-search-history'
  const SUBTITLE_SEARCH_HISTORY_LIMIT = 8

  function subtitleSearchHistory () {
    try {
      const raw = JSON.parse(localSetting(SUBTITLE_SEARCH_HISTORY_KEY) || '[]')
      if (!Array.isArray(raw)) return []
      return raw
        .filter((item) => item && typeof item.query === 'string' && item.query.trim())
        .map((item) => ({
          query: item.query.trim(),
          language: typeof item.language === 'string' && item.language ? item.language : 'en'
        }))
        .slice(0, SUBTITLE_SEARCH_HISTORY_LIMIT)
    } catch {
      return []
    }
  }

  function saveSubtitleSearchHistory (query, language) {
    const normalized = String(query || '').trim()
    if (!normalized) return subtitleSearchHistory()
    const entry = { query: normalized, language: language || preferredSubtitleLanguage() }
    const next = [
      entry,
      ...subtitleSearchHistory().filter((item) =>
        item.query.toLowerCase() !== normalized.toLowerCase() || item.language !== entry.language)
    ].slice(0, SUBTITLE_SEARCH_HISTORY_LIMIT)
    setLocalSetting(SUBTITLE_SEARCH_HISTORY_KEY, JSON.stringify(next))
    return next
  }

  function renderSubtitleSearchModal () {
    const search = state.subtitleSearch
    if (!search) return
    const entry = state.subtitles[search.key]
    const activeId = entry?.activeId || null
    const options = SUBTITLE_LANGUAGES.map(([value, label]) => `<option value="${esc(value)}"${value === search.language ? ' selected' : ''}>${esc(label)}</option>`).join('')
    const error = search.error ? `<div class="metadata-match-note is-error">${esc(search.error)}</div>` : ''
    const history = Array.isArray(search.history) ? search.history : []
    const historyMarkup = history.length
      ? `<div class="subtitle-search-history">
          <div class="subtitle-search-history-head">
            <span>Recent searches</span>
            <button class="btn btn-quiet btn-sm" type="button" data-action="clear-subtitle-search-history"${search.busy ? ' disabled' : ''}>Clear</button>
          </div>
          <div class="subtitle-search-history-list">
            ${history.map((item) => {
              const languageLabel = SUBTITLE_LANGUAGES.find(([value]) => value === item.language)?.[1] || item.language
              return `<button class="subtitle-search-chip" type="button" data-action="use-subtitle-search" data-query="${esc(item.query)}" data-language="${esc(item.language)}" title="${esc(`${item.query} · ${languageLabel}`)}" aria-label="${esc(`Search ${item.query} in ${languageLabel}`)}"${search.busy ? ' disabled' : ''}><span>${esc(item.query)}</span><small>${esc(languageLabel)}</small></button>`
            }).join('')}
          </div>
        </div>`
      : ''
    const results = Array.isArray(search.results) ? search.results : []
    const resultsMarkup = results.length
      ? `<div class="subtitle-results">
          <div class="subtitle-results-head">
            <span>${esc(plural(results.length, 'result'))}${search.resolvedTitle ? ` for ${esc(search.resolvedTitle)}` : ''}</span>
          </div>
          <div class="subtitle-results-list">
            ${results.map((track, index) => {
              const language = SUBTITLE_LANGUAGES.find(([value]) => value === track.language)?.[1] || (track.language ? String(track.language).toUpperCase() : 'Unknown')
              const fileName = track.fileName || track.label || 'Subtitle'
              const releaseGroup = track.releaseGroup || ''
              const score = track.score != null && Number.isFinite(Number(track.score)) ? Number(track.score) : null
              const active = activeId === track.id
              const best = search.defaultId === track.id
              return `<button class="subtitle-result${active ? ' is-active' : ''}${best ? ' is-best' : ''}" type="button" data-action="choose-subtitle-result" data-index="${index}"${search.busy ? ' disabled' : ''}>
                <span class="subtitle-result-copy">
                  <span class="subtitle-result-name">${esc(fileName)}</span>
                  <span class="subtitle-result-meta">
                    <span class="subtitle-result-language">${esc(language)}</span>
                    ${releaseGroup ? `<span>${esc(releaseGroup)}</span>` : ''}
                    ${score != null ? `<span>Score ${esc(score)}</span>` : ''}
                  </span>
                </span>
                <span class="subtitle-result-badges">
                  ${best ? '<span class="subtitle-result-badge is-best">Best match</span>' : ''}
                  ${active ? '<span class="subtitle-result-badge is-active">Active</span>' : ''}
                </span>
              </button>`
            }).join('')}
          </div>
        </div>`
      : ''
    const emptyMarkup = search.searched && !search.busy && !search.error && !results.length
      ? '<div class="subtitle-search-empty">No online subtitles found for that search.</div>'
      : ''
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal subtitle-search-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('subtitles')}</div>
          <h2 id="modal-title">Search subtitles</h2>
          <p class="metadata-match-file">${esc(search.hint || '')}</p>
          <div class="addon-settings-form">
            <label class="addon-setting-row" for="subtitle-search-query">
              <span class="addon-setting-copy"><strong>Title or release</strong><span class="settings-detail">Movie or series name; season and episode are kept from the video.</span></span>
              <input class="addon-setting-input" id="subtitle-search-query" type="text" value="${esc(search.query)}" placeholder="e.g. The Mentalist S01E07" autocomplete="off" spellcheck="false"${search.busy ? ' disabled' : ''}>
            </label>
            <label class="addon-setting-row" for="subtitle-search-language">
              <span class="addon-setting-copy"><strong>Language</strong><span class="settings-detail">Preferred subtitle language.</span></span>
              <select class="settings-select" id="subtitle-search-language"${search.busy ? ' disabled' : ''}>${options}</select>
            </label>
          </div>
          ${resultsMarkup}
          ${emptyMarkup}
          ${historyMarkup}
          ${error}
          <div class="modal-actions">
            <button class="btn btn-secondary" type="button" data-action="modal-cancel"${search.busy ? ' disabled' : ''}>${results.length ? 'Close' : 'Cancel'}</button>
            <button class="btn btn-primary" type="button" data-action="run-subtitle-search"${search.busy ? ' disabled' : ''}>${search.busy ? 'Searching…' : 'Search'}</button>
          </div>
        </div>
      </div>`
  }

  function openSubtitleSearchModal (key) {
    const entry = state.subtitles[key]
    if (!entry?.target) return
    state.subtitleSearch = {
      key,
      hint: entry.hint || '',
      query: entry.onlineLabel || entry.hint || '',
      language: preferredSubtitleLanguage(),
      history: subtitleSearchHistory(),
      results: Array.isArray(entry.online) ? entry.online : [],
      defaultId: entry.onlineDefaultId || null,
      resolvedTitle: entry.onlineLabel || '',
      searched: Boolean(entry.online.length || entry.onlineError),
      busy: false,
      error: entry.onlineError || null
    }
    state.modal = { title: 'Search subtitles', busy: false, onConfirm: async () => {} }
    renderSubtitleSearchModal()
    requestAnimationFrame(() => {
      els.modalRoot.querySelector('#subtitle-search-query')?.focus()
    })
  }

  async function runSubtitleSearch () {
    const search = state.subtitleSearch
    if (!search || search.busy) return
    const queryInput = els.modalRoot.querySelector('#subtitle-search-query')
    const languageSelect = els.modalRoot.querySelector('#subtitle-search-language')
    if (queryInput) search.query = queryInput.value
    if (languageSelect) search.language = languageSelect.value
    const query = String(search.query || '').trim()
    if (!query) {
      search.error = 'Type a title or release name.'
      renderSubtitleSearchModal()
      requestAnimationFrame(() => els.modalRoot.querySelector('#subtitle-search-query')?.focus())
      return
    }
    const entry = state.subtitles[search.key]
    if (!entry?.target) {
      closeModal()
      return
    }
    const key = search.key
    const hint = search.hint || ''
    const language = search.language || preferredSubtitleLanguage()
    search.history = saveSubtitleSearchHistory(query, language)
    search.busy = true
    search.error = null
    search.results = []
    search.defaultId = null
    search.resolvedTitle = ''
    search.searched = false
    if (state.modal) state.modal.busy = true
    renderSubtitleSearchModal()
    const pending = searchOnlineSubtitles(key, hint, { query, preferredLanguage: language })
    const generation = entry.onlineGeneration
    await pending
    if (state.subtitleSearch !== search) return
    if (state.subtitles[key]?.target !== entry.target || entry.onlineGeneration !== generation) {
      closeModal()
      return
    }
    search.busy = false
    if (state.modal) state.modal.busy = false
    search.results = Array.isArray(entry.online) ? entry.online : []
    search.defaultId = entry.onlineDefaultId || null
    search.resolvedTitle = entry.onlineLabel || ''
    search.searched = true
    search.error = entry.onlineError || null
    renderSubtitleSearchModal()
  }

  function localSubtitleMatch (entry, preferred = preferredSubtitleLanguage()) {
    const sidecar = entry.tracks.find((track) => track.id.startsWith('sidecar:') && track.language === preferred)
    if (sidecar) return sidecar
    return entry.tracks.find((track) => track.id.startsWith('embedded:') && track.language === preferred) || null
  }

  // The first suitable subtitle is applied automatically: a sidecar in the
  // user's language wins, then a preferred-language embedded track; either
  // local match skips the online search entirely. Any manual choice stops this
  // from happening again for the current playback.
  async function maybeAutoSelectSubtitle (key) {
    const entry = state.subtitles[key]
    if (entry.userChosen || entry.autoTried || entry.activeId) return
    const localMatch = localSubtitleMatch(entry)
    const candidate = localMatch?.id || entry.onlineDefaultId
    if (!candidate) return
    entry.autoTried = true
    await changeSubtitle(key, candidate, { auto: true })
  }

  const SUBTITLE_POSITION_KEY = 'streami-subtitle-position'
  const SUBTITLE_SYNC_KEY = 'streami-subtitle-sync'
  const SUBTITLE_SIZE_KEY = 'streami-subtitle-size'
  const SUBTITLE_BACKGROUND_KEY = 'streami-subtitle-background'

  function subtitleTargetKey (key) {
    const target = key ? state.subtitles[key]?.target : null
    if (!target) return null
    if (target.kind === 'torrent') return `torrent:${String(target.infoHash)}:${Number(target.fileIndex)}`
    if (target.kind === 'library') return `library:${String(target.id)}`
    return null
  }

  function subtitleSettingKey (baseKey, key) {
    const targetKey = subtitleTargetKey(key)
    return targetKey ? `${baseKey}:${targetKey}` : baseKey
  }

  function subtitleNumber (baseKey, key, min, max, fallback) {
    const scoped = key ? localSetting(subtitleSettingKey(baseKey, key)) : null
    const raw = scoped != null ? scoped : localSetting(baseKey)
    const value = Number(raw)
    return Number.isFinite(value) && value >= min && value <= max ? value : fallback
  }

  function subtitlePosition (key = null) {
    return subtitleNumber(SUBTITLE_POSITION_KEY, key, 2, 40, 10)
  }

  function subtitleSync (key = null) {
    return Math.round(subtitleNumber(SUBTITLE_SYNC_KEY, key, -10, 10, 0) * 10) / 10
  }

  function setSubtitlePosition (key, value) {
    setLocalSetting(subtitleSettingKey(SUBTITLE_POSITION_KEY, key), String(value))
  }

  function setSubtitleSync (key, value) {
    setLocalSetting(subtitleSettingKey(SUBTITLE_SYNC_KEY, key), String(value))
  }

  function subtitleSize () {
    const raw = localSetting(SUBTITLE_SIZE_KEY)
    if (!raw) return 1
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0.85 && value <= 1.45 ? value : 1
  }

  function subtitleBackground () {
    const raw = localSetting(SUBTITLE_BACKGROUND_KEY)
    if (!raw) return 0.55
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 && value <= 0.8 ? value : 0.55
  }

  function subtitleOverlay (key) {
    return key === 'stream' ? els.streamSubtitleOverlay : els.localSubtitleOverlay
  }

  function syncAndroidSubtitleStyle (key) {
    if (!androidPlayerActive(key)) return
    api.androidPlayer.setSubtitleStyle(subtitleSize(), subtitleBackground(), subtitlePosition(key)).catch(() => {})
  }

  function androidSubtitleText (key) {
    const entry = state.subtitles[key]
    if (!entry || !entry.cues.length) return ''
    const time = Math.max(0, state.androidPlayer.position || 0) - subtitleSync(key)
    for (const cue of entry.cues) {
      if (cue.start > time) break
      if (time <= cue.end) return cue.text
    }
    return ''
  }

  function syncAndroidSubtitle (key) {
    if (!androidPlayerActive(key)) return
    const entry = state.subtitles[key]
    if (!entry) return
    const text = androidSubtitleText(key)
    if (entry.nativeText === text) return
    entry.nativeText = text
    api.androidPlayer.setSubtitleText(text).catch(() => {})
  }

  function refreshSubtitleControls () {
    const root = document.documentElement.style
    root.setProperty('--subtitle-scale', String(subtitleSize()))
    root.setProperty('--subtitle-bg', String(subtitleBackground()))

    const settingsPosition = subtitlePosition()
    const settingsOffset = subtitleSync()
    for (const node of document.querySelectorAll('#view-settings .subtitle-position-value')) node.textContent = `${settingsPosition}%`
    for (const node of document.querySelectorAll('#view-settings .subtitle-sync-value')) {
      node.textContent = `${settingsOffset > 0 ? '+' : ''}${settingsOffset.toFixed(1)}s`
    }

    const streamPosition = subtitlePosition('stream')
    const streamOffset = subtitleSync('stream')
    for (const node of document.querySelectorAll('#view-player .subtitle-position-value')) node.textContent = `${streamPosition}%`
    for (const node of document.querySelectorAll('#view-player .subtitle-sync-value')) {
      node.textContent = `${streamOffset > 0 ? '+' : ''}${streamOffset.toFixed(1)}s`
    }

    if (els.streamSubtitleOverlay) els.streamSubtitleOverlay.style.bottom = `${streamPosition}%`
    if (els.localSubtitleOverlay) els.localSubtitleOverlay.style.bottom = `${subtitlePosition('local')}%`
    syncAndroidSubtitleStyle('stream')
    syncAndroidSubtitleStyle('local')
    syncAndroidSubtitle('stream')
    syncAndroidSubtitle('local')
  }

  function parseVtt (text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
    const cues = []
    const timing = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{3})/
    let index = 0
    while (index < lines.length) {
      const match = timing.exec(lines[index])
      if (!match) {
        index += 1
        continue
      }
      const seconds = (hours, minutes, secs, ms) =>
        Number(hours || 0) * 3600 + Number(minutes) * 60 + Number(secs) + Number(ms) / 1000
      const start = seconds(match[1], match[2], match[3], match[4])
      const end = seconds(match[5], match[6], match[7], match[8])
      index += 1
      const textLines = []
      while (index < lines.length && lines[index].trim() !== '') {
        textLines.push(lines[index])
        index += 1
      }
      const cueText = textLines.join('\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/&nbsp;/g, ' ')
        .trim()
      if (cueText && end > start) cues.push({ start, end, text: cueText, translated: '' })
    }
    return cues.sort((a, b) => a.start - b.start)
  }

  function updateSubtitleOverlay (key) {
    const entry = state.subtitles[key]
    const overlay = subtitleOverlay(key)
    if (!entry || !overlay) return
    if (androidPlayerActive(key)) {
      syncAndroidSubtitle(key)
      return
    }

    if (entry.cues.length === 0) {
      if (overlay.textContent) overlay.textContent = ''
      return
    }

    const video = subtitleVideo(key)
    // Positive sync delays subtitles (they were appearing early).
    const time = video.currentTime - subtitleSync(key)
    let text = ''
    const translate = Boolean(entry.translate) && hasSubtitleTransformAddon()
    for (const cue of entry.cues) {
      if (cue.start > time) break
      if (time <= cue.end) {
        text = translate ? (cue.translated || cue.text) : cue.text
        break
      }
    }
    if (overlay.textContent !== text) overlay.textContent = text

    // Animate only while playing; media events update it when paused/seeking.
    if (!video.paused && !entry.rafId) {
      entry.rafId = requestAnimationFrame(() => {
        entry.rafId = null
        updateSubtitleOverlay(key)
      })
    }
    requestSubtitleTranslations(key)
  }

  function attachSubtitleTrack (key, { vtt, label, language }) {
    const entry = state.subtitles[key]
    clearSubtitleTrack(key)
    if (!vtt) return
    // Native <track> rendering cannot be repositioned or time-shifted, so the
    // cues are drawn in our own overlay instead.
    entry.activeVtt = vtt
    entry.activeLabel = label || 'subtitle'
    entry.activeLanguage = language || null
    entry.cues = parseVtt(vtt)
    if (autoTranslateEnabled()) entry.translate = true
    if (androidPlayerActive(key)) api.androidPlayer.selectSubtitle(-1).catch(() => {})
    updateSubtitleOverlay(key)
  }

  async function changeSubtitle (key, value, { auto = false } = {}) {
    const entry = state.subtitles[key]

    if (value === '__search__') {
      renderSubtitleBar(key)
      openSubtitleSearchModal(key)
      return
    }

    if (!auto) entry.userChosen = true

    if (value === '__open__') {
      renderSubtitleBar(key)
      try {
        const picked = await invoke('openSubtitleFile')
        if (!picked || picked.canceled) return
        attachSubtitleTrack(key, picked)
        entry.tracks = [...entry.tracks.filter((track) => track.id !== '__external__'), { id: '__external__', label: picked.label }]
        entry.activeId = '__external__'
      } catch (error) {
        showToast(error.message, 'error')
      }
      renderSubtitleBar(key)
      return
    }

    if (value.startsWith('native:')) {
      if (!androidPlayerActive(key)) return
      const index = Number(value.slice(7))
      const result = await api.androidPlayer.selectSubtitle(index)
      if (!result?.ok) {
        showToast(result?.error || 'Could not select the subtitle.', 'error')
        return
      }
      clearSubtitleTrack(key)
      entry.activeId = value
      renderSubtitleBar(key)
      return
    }

    if (value === 'off') {
      clearSubtitleTrack(key)
      entry.activeId = null
      if (androidPlayerActive(key)) api.androidPlayer.selectSubtitle(-1).catch(() => {})
      renderSubtitleBar(key)
      return
    }

    if (!entry.target) return
    const target = entry.target
    entry.loading = true
    renderSubtitleBar(key)
    try {
      const result = await invoke('loadSubtitle', target, value)
      if (entry.target !== target) return
      attachSubtitleTrack(key, result)
      entry.activeId = value
    } catch (error) {
      if (entry.target !== target) return
      showToast(error.message, 'error')
    } finally {
      if (entry.target === target) {
        entry.loading = false
        renderSubtitleBar(key)
      }
    }
  }

  function renderAudioTracks () {
    const group = els.streamAudioGroup
    if (!group) return
    const stream = state.activeStream
    const tracks = Array.isArray(stream?.audios) ? stream.audios : []
    const show = Boolean(stream && tracks.length > 1)
    group.classList.toggle('hidden', !show)
    const key = show
      ? `${stream.audioIndex || 0}:${tracks.map((track) => `${track.ordinal}:${track.label}`).join('|')}`
      : ''
    if (state.audioTracksKey !== key) {
      state.audioTracksKey = key
      if (!show) {
        els.streamAudioSelect.innerHTML = ''
      } else {
        els.streamAudioSelect.innerHTML = tracks
          .map((track) => `<option value="${track.ordinal}"${track.ordinal === (stream.audioIndex || 0) ? ' selected' : ''}>${esc(track.label)}</option>`)
          .join('')
      }
    }
    if (show) els.streamAudioSelect.value = String(stream.audioIndex || 0)
  }

  function renderLocalAudioTracks () {
    const group = els.localAudioGroup
    if (!group) return
    const playback = state.localPlayback
    const tracks = Array.isArray(playback?.audios) ? playback.audios : []
    const show = Boolean(playback && tracks.length > 1)
    group.classList.toggle('hidden', !show)
    const key = show
      ? `${playback.audioIndex || 0}:${tracks.map((track) => `${track.ordinal}:${track.label}`).join('|')}`
      : ''
    if (state.localAudioTracksKey !== key) {
      state.localAudioTracksKey = key
      if (!show) {
        els.localAudioSelect.innerHTML = ''
      } else {
        els.localAudioSelect.innerHTML = tracks
          .map((track) => `<option value="${track.ordinal}"${track.ordinal === (playback.audioIndex || 0) ? ' selected' : ''}>${esc(track.label)}</option>`)
          .join('')
      }
    }
    if (show) els.localAudioSelect.value = String(playback.audioIndex || 0)
  }

  async function switchAudio (audioIndex) {
    const current = state.activeStream
    if (!current || current.local) return
    if (androidPlayerActive('stream')) {
      const result = await api.androidPlayer.selectAudio(audioIndex)
      if (!result?.ok) {
        showToast(result?.error || 'Could not switch audio.', 'error')
        renderAudioTracks()
        return
      }
      state.androidPlayer.selectedAudio = audioIndex
      current.audioIndex = audioIndex
      renderAudioTracks()
      const label = state.androidPlayer.audioTracks.find((track) => track.index === audioIndex)?.label || 'default'
      showToast(`Audio: ${label}`, 'info')
      return
    }
    const video = els.streamVideo
    const startTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
    const autoplay = !video.paused

    try {
      const result = await invoke('streamFile', current.infoHash, current.fileIndex, { audioIndex })
      if (state.activeStream !== current) return
      state.activeStream = { ...current, ...result, local: false }
      state.streamSwitch = { autoplay, startTime }
      state.loadedStreamKey = null
      loadStreamSource(state.activeStream)
      renderAudioTracks()
      const label = result.audios?.find((track) => track.ordinal === result.audioIndex)?.label || 'default'
      showToast(`Audio: ${label}`, 'info')
    } catch (error) {
      renderAudioTracks()
      showToast(error.message, 'error')
    }
  }

  async function switchLocalAudio (audioIndex) {
    const playback = state.localPlayback
    if (!playback?.id) return
    const entry = findEntry(playback.id)
    if (!entry) return
    if (androidPlayerActive('local')) {
      const result = await api.androidPlayer.selectAudio(audioIndex)
      if (!result?.ok) {
        showToast(result?.error || 'Could not switch audio.', 'error')
        renderLocalAudioTracks()
        return
      }
      state.androidPlayer.selectedAudio = audioIndex
      playback.audioIndex = audioIndex
      renderLocalAudioTracks()
      const label = state.androidPlayer.audioTracks.find((track) => track.index === audioIndex)?.label || 'default'
      showToast(`Audio: ${label}`, 'info')
      return
    }
    const video = els.localVideo
    const startTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
    const autoplay = !video.paused
    const previousIndex = playback.audioIndex || 0

    try {
      const info = await invoke('getLibraryMediaInfo', entry.id, { audioIndex })
      if (state.localPlayback !== playback) return
      playback.audios = Array.isArray(info?.audios) ? info.audios : playback.audios
      playback.audioIndex = Number.isInteger(info?.audioIndex) ? info.audioIndex : 0
      playback.duration = info?.duration || playback.duration
      playback.restart = false
      clearNextUp('local')
      if (state.mse.video === video) mseStop()
      pauseVideo(video)
      video.removeAttribute('src')
      video.load()
      applyPlaybackRate(video)
      setLocalLoader('loading', 'Switching audio…', 'Preparing the selected audio track.')
      startLocalMedia(entry, playback, info, { startTime, autoplay })
      renderLocalAudioTracks()
      const label = playback.audios?.find((track) => track.ordinal === playback.audioIndex)?.label || 'default'
      showToast(`Audio: ${label}`, 'info')
    } catch (error) {
      playback.audioIndex = previousIndex
      renderLocalAudioTracks()
      showToast(error.message, 'error')
    }
  }

  // ------------------------------------------------------------------ browse

  const FILE_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

  function savedTitlesFor (list) {
    const entries = state.snapshot?.savedTitles || []
    return entries
      .filter((entry) => list === 'watchlist' ? entry.watchlist : entry.favorite)
      .sort((a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime())
  }

  function savedEntryFor (item) {
    if (!item) return null
    const mediaType = item.mediaType || state.discover.mediaType
    return (state.snapshot?.savedTitles || []).find((entry) => entry.id === item.id && entry.mediaType === mediaType) || null
  }

  function savedDiscoverItem (entry) {
    return {
      id: entry.id,
      name: entry.title,
      year: entry.year || '',
      poster: entry.poster || null,
      rating: null,
      mediaType: entry.mediaType
    }
  }

  function discoverSavedPayload () {
    const discover = state.discover
    const item = discover.selected
    if (!item) return null
    const meta = discover.meta
    return {
      id: item.id,
      mediaType: discover.mediaType,
      title: meta?.name || item.name,
      year: meta?.year || item.year || '',
      poster: meta?.poster || item.poster || null
    }
  }

  function markDiscoverDirty () {
    state.discover.dirty = true
    if (state.view === 'discover') renderDiscoverView()
  }

  function ensureDiscoverLoaded () {
    const discover = state.discover
    if (discover.movies.length || discover.loading || discover.error) return
    loadCatalog(discover.catalog)
  }

  function resetDiscoverDetail (discover) {
    discover.selected = null
    discover.meta = null
    discover.metaLoading = false
    discover.metaError = null
    discover.season = null
    discover.episode = null
    discover.streams = []
    discover.streamsLoading = false
    discover.streamsError = null
    discover.streamsLabel = ''
    discover.streamFilters = { quality: '', provider: '', minSeeders: 0 }
    discover.titleSeq += 1
    discover.streamSeq += 1
  }

  function normalizeDiscoverGenre (mediaType, genre) {
    const value = String(genre || '')
    const options = mediaType === 'anime' ? ANIME_GENRES : GENRES
    return options.includes(value) ? value : ''
  }

  async function loadCatalog (catalogId = state.discover.catalog, { search = '', genre = state.discover.genre } = {}) {
    const discover = state.discover
    discover.catalog = catalogId
    discover.savedView = ''
    discover.query = search
    discover.genre = normalizeDiscoverGenre(discover.mediaType, genre)
    discover.movies = []
    discover.loading = true
    discover.loadingMore = false
    discover.hasMore = false
    discover.page = 1
    discover.nextSkip = 0
    discover.error = null
    resetDiscoverDetail(discover)
    const seq = ++discover.listSeq
    markDiscoverDirty()

    try {
      const result = discover.mediaType === 'anime'
        ? await invoke('animeListPage', {
            search,
            sort: catalogId === 'imdbRating' ? 'score' : 'popular',
            genre: discover.genre,
            page: 1
          })
        : search
          ? await invoke('catalogSearch', discover.mediaType, search, discover.genre)
          : await invoke('catalogListPage', discover.mediaType, catalogId, discover.genre, { skip: 0 })
      if (seq !== discover.listSeq) return
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
      discover.movies = items
      discover.hasMore = Boolean(result?.hasMore)
      discover.page = Number.isInteger(result?.page) ? result.page : 1
      discover.nextSkip = Number.isInteger(result?.nextSkip) ? result.nextSkip : items.length
    } catch (error) {
      if (seq !== discover.listSeq) return
      discover.error = error.message
    } finally {
      if (seq === discover.listSeq) {
        discover.loading = false
        markDiscoverDirty()
      }
    }
  }

  async function loadMoreCatalog () {
    const discover = state.discover
    if (discover.savedView || discover.loading || discover.loadingMore || !discover.hasMore || discover.selected || discover.error) return
    discover.loadingMore = true
    markDiscoverDirty()
    const seq = discover.listSeq

    try {
      const result = discover.mediaType === 'anime'
        ? await invoke('animeListPage', {
            search: discover.query,
            sort: discover.catalog === 'imdbRating' ? 'score' : 'popular',
            genre: discover.genre,
            page: discover.page + 1
          })
        : await invoke('catalogListPage', discover.mediaType, discover.catalog, discover.genre, { skip: discover.nextSkip })
      if (seq !== discover.listSeq) return
      const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : []
      const seen = new Set(discover.movies.map((movie) => movie.id))
      discover.movies = [...discover.movies, ...items.filter((movie) => !seen.has(movie.id))]
      discover.hasMore = Boolean(result?.hasMore) && items.length > 0
      if (discover.mediaType === 'anime') {
        discover.page = Number.isInteger(result?.page) ? result.page : discover.page + 1
      } else {
        discover.nextSkip = Number.isInteger(result?.nextSkip) ? result.nextSkip : discover.nextSkip + items.length
      }
    } catch (error) {
      if (seq !== discover.listSeq) return
      showToast(error.message, 'error')
    } finally {
      if (seq === discover.listSeq) {
        discover.loadingMore = false
        markDiscoverDirty()
      }
    }
  }

  function openDiscoverTitle (id, mediaType = null) {
    const discover = state.discover
    const targetType = ['movie', 'series', 'anime'].includes(mediaType) ? mediaType : discover.mediaType
    const saved = (state.snapshot?.savedTitles || []).find((entry) => entry.id === id && entry.mediaType === targetType)
    const catalogItem = discover.mediaType === targetType ? discover.movies.find((movie) => movie.id === id) : null
    const item = catalogItem || (saved ? savedDiscoverItem(saved) : null)
    if (!item) return

    discover.mediaType = targetType
    discover.selected = item
    discover.meta = null
    discover.metaLoading = true
    discover.metaError = null
    discover.season = null
    discover.episode = null
    discover.streams = []
    discover.streamsLoading = false
    discover.streamsError = null
    discover.streamsLabel = ''
    discover.streamFilters = { quality: '', provider: '', minSeeders: 0 }
    const seq = ++discover.titleSeq
    discover.streamSeq += 1
    markDiscoverDirty()

    const isAnime = discover.mediaType === 'anime'
    const metaRequest = isAnime
      ? invoke('animeMeta', item.id)
      : invoke('catalogMeta', discover.mediaType, item.id)

    metaRequest
      .then((meta) => {
        if (seq !== discover.titleSeq) return
        discover.meta = meta
        if (isAnime) {
          if (meta.type === 'series' && meta.videos.length) {
            discover.season = 1
          } else if (meta.imdbId) {
            loadStreamsFor(meta.imdbId, '')
          } else {
            discover.streamsError = 'Could not match this anime to an IMDb entry, so torrents are unavailable.'
          }
          return
        }
        if (discover.mediaType === 'series') {
          const seasons = seasonsOf(meta.videos)
          if (seasons.length) discover.season = seasons.includes(1) ? 1 : seasons[0]
        }
      })
      .catch((error) => {
        if (seq !== discover.titleSeq) return
        discover.metaError = error.message
      })
      .finally(() => {
        if (seq !== discover.titleSeq) return
        discover.metaLoading = false
        markDiscoverDirty()
      })

    if (!isAnime && discover.mediaType === 'movie') loadStreamsFor(item.id, '')
  }

  function loadStreamsFor (videoId, label) {
    const discover = state.discover
    discover.streams = []
    discover.streamsLoading = true
    discover.streamsError = null
    discover.streamsLabel = label
    const seq = ++discover.streamSeq
    markDiscoverDirty()

    invoke('catalogStreams', videoId)
      .then((streams) => {
        if (seq !== discover.streamSeq) return
        discover.streams = streams
        const providers = new Set(streams.map((option) => option.provider || ''))
        if (discover.streamFilters.provider === '__none__') {
          if (!providers.has('')) discover.streamFilters.provider = ''
        } else if (discover.streamFilters.provider && !providers.has(discover.streamFilters.provider)) {
          discover.streamFilters.provider = ''
        }
      })
      .catch((error) => {
        if (seq !== discover.streamSeq) return
        discover.streamsError = error.message
      })
      .finally(() => {
        if (seq !== discover.streamSeq) return
        discover.streamsLoading = false
        markDiscoverDirty()
      })
  }

  function selectSeason (season) {
    const discover = state.discover
    discover.season = season
    discover.episode = null
    discover.streams = []
    discover.streamsLoading = false
    discover.streamsError = null
    discover.streamsLabel = ''
    discover.streamSeq += 1
    markDiscoverDirty()
  }

  function selectEpisode (id) {
    const discover = state.discover
    const episode = discover.meta?.videos?.find((video) => video.id === id)
    if (!episode) return
    discover.episode = episode
    loadStreamsFor(episode.id, `S${episode.season}E${episode.episode} · ${episode.name}`)
  }

  function closeDiscoverTitle () {
    resetDiscoverDetail(state.discover)
    markDiscoverDirty()
  }

  function seasonsOf (videos) {
    const seasons = [...new Set((videos || []).map((video) => video.season))]
    return seasons.sort((a, b) => (a === 0 ? Number.MAX_SAFE_INTEGER : a) - (b === 0 ? Number.MAX_SAFE_INTEGER : b))
  }

  function episodesOf (videos, season) {
    return (videos || [])
      .filter((video) => video.season === season)
      .sort((a, b) => a.episode - b.episode)
  }

  function renderDiscoverView () {
    state.discover.dirty = false
    renderDiscoverTabs()
    renderGenreTabs()
    renderDiscoverStatus()
    renderDiscoverGrid()
    renderDiscoverMore()
    renderDiscoverDetail()
  }

  function renderGenreTabs () {
    if (!els.discoverGenres) return
    const discover = state.discover
    if (discover.savedView) {
      els.discoverGenres.classList.add('hidden')
      els.discoverGenres.innerHTML = ''
      return
    }
    els.discoverGenres.classList.remove('hidden')
    const current = discover.genre
    const genres = discover.mediaType === 'anime' ? ANIME_GENRES : GENRES
    els.discoverGenres.innerHTML = ['', ...genres]
      .map((genre) => `<button class="catalog-tab genre-tab${genre === current ? ' is-active' : ''}" type="button" data-action="discover-genre" data-genre="${esc(genre)}">${genre ? esc(genre) : 'All genres'}</button>`)
      .join('')
  }

  function renderDiscoverTabs () {
    const discover = state.discover
    const savedView = discover.savedView
    for (const tab of els.discoverMedia.querySelectorAll('[data-media]')) {
      tab.classList.toggle('is-active', !savedView && tab.dataset.media === discover.mediaType)
    }
    for (const tab of els.discoverTabs.querySelectorAll('[data-catalog]')) {
      tab.classList.toggle('is-active', !savedView && !discover.query && tab.dataset.catalog === discover.catalog)
    }
    if (els.discoverSaved) {
      const counts = { watchlist: savedTitlesFor('watchlist').length, favorites: savedTitlesFor('favorites').length }
      for (const tab of els.discoverSaved.querySelectorAll('[data-saved]')) {
        tab.classList.toggle('is-active', tab.dataset.saved === savedView)
        const count = tab.querySelector('.saved-count')
        if (count) count.textContent = String(counts[tab.dataset.saved] || 0)
      }
    }
  }

  function renderDiscoverStatus () {
    const discover = state.discover
    if (discover.selected) {
      els.discoverStatus.innerHTML = ''
      return
    }
    if (discover.savedView) {
      const entries = savedTitlesFor(discover.savedView)
      if (entries.length === 0) {
        const label = discover.savedView === 'watchlist'
          ? 'Your Watchlist is empty. Open a title and choose Add to Watchlist.'
          : 'Your Favorites is empty. Open a title and choose Favorite.'
        els.discoverStatus.innerHTML = `<div class="catalog-note"><span>${esc(label)}</span></div>`
      } else {
        els.discoverStatus.innerHTML = ''
      }
      return
    }
    if (discover.loading) {
      els.discoverStatus.innerHTML = '<div class="catalog-note"><span class="spinner" aria-hidden="true"></span><span>Loading catalog…</span></div>'
      return
    }
    if (discover.error) {
      els.discoverStatus.innerHTML = `<div class="catalog-note is-error">${icon('alert')}<span>${esc(discover.error)}</span><button class="btn btn-secondary btn-sm" type="button" data-action="discover-retry">${icon('retry')}Retry</button></div>`
      return
    }
    if (discover.movies.length === 0) {
      const noun = discover.mediaType === 'series' ? 'series' : discover.mediaType === 'anime' ? 'anime' : 'movies'
      const label = discover.query ? `No ${noun} found for “${esc(discover.query)}”.` : `No ${noun} in this catalog right now.`
      els.discoverStatus.innerHTML = `<div class="catalog-note"><span>${label}</span></div>`
      return
    }
    els.discoverStatus.innerHTML = ''
  }

  function renderDiscoverGrid () {
    const discover = state.discover
    if (discover.selected) {
      els.discoverGrid.innerHTML = ''
      return
    }
    if (discover.savedView) {
      els.discoverGrid.innerHTML = savedTitlesFor(discover.savedView).map((entry) => renderPosterCard(savedDiscoverItem(entry))).join('')
      return
    }
    if (discover.loading || discover.error) {
      els.discoverGrid.innerHTML = ''
      return
    }
    els.discoverGrid.innerHTML = discover.movies.map(renderPosterCard).join('')
  }

  function renderDiscoverMore () {
    if (!els.discoverMore) return
    const discover = state.discover
    if (discover.savedView || discover.selected || discover.loading || discover.error || !discover.hasMore || discover.movies.length === 0) {
      els.discoverMore.innerHTML = ''
      return
    }
    els.discoverMore.innerHTML = `<button class="btn btn-secondary" type="button" data-action="discover-load-more" ${discover.loadingMore ? 'disabled' : ''}>${discover.loadingMore ? '<span class="spinner spinner-xs" aria-hidden="true"></span>Loading…' : 'Load more'}</button>`
  }

  function renderPosterCard (movie) {
    return `
      <button class="poster-card" type="button" data-action="discover-open" data-id="${esc(movie.id)}" data-media="${esc(movie.mediaType || state.discover.mediaType)}">
        <span class="poster-art${movie.poster ? '' : ' is-missing'}" data-poster-box>
          ${movie.poster ? `<img data-poster src="${esc(movie.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}
          <span class="poster-fallback">${icon('film')}</span>
          ${movie.rating ? `<span class="poster-rating">★ ${esc(movie.rating)}</span>` : ''}
        </span>
        <span class="poster-name">${esc(movie.name)}</span>
        <span class="poster-year">${esc(movie.year)}</span>
      </button>`
  }

  function renderDiscoverDetail () {
    const discover = state.discover
    const item = discover.selected
    if (!item) {
      els.discoverDetail.innerHTML = ''
      return
    }

    const meta = discover.meta
    const poster = meta?.poster || item.poster
    const year = meta?.year || item.year
    const rating = meta?.rating || item.rating
    const facts = []
    if (year) facts.push(year)
    if (meta?.runtime) facts.push(meta.runtime)
    if (rating) facts.push(`IMDb ${rating}`)
    if (meta?.director?.length) facts.push(meta.director.join(', '))

    const genres = Array.isArray(meta?.genres) ? meta.genres : []
    const plot = meta?.description || (discover.metaLoading ? 'Loading details…' : 'No description available.')
    const isSeries = discover.mediaType === 'series' || (discover.mediaType === 'anime' && meta?.type === 'series')
    const savedEntry = savedEntryFor(item)
    const inWatchlist = Boolean(savedEntry?.watchlist)
    const isFavorite = Boolean(savedEntry?.favorite)

    els.discoverDetail.innerHTML = `
      <div class="movie-detail">
        <button class="back-link" type="button" data-action="discover-back">${icon('arrow-left')}Back to Browse</button>
        <div class="movie-hero">
          <div class="movie-poster${poster ? '' : ' is-missing'}" data-poster-box>
            ${poster ? `<img data-poster src="${esc(poster)}" alt="" referrerpolicy="no-referrer">` : ''}
            <span class="poster-fallback">${icon('film')}</span>
          </div>
          <div class="movie-info">
            <h2>${esc(meta?.name || item.name)}${year ? ` <span class="movie-year">${esc(year)}</span>` : ''}</h2>
            <div class="movie-meta">${facts.map((fact) => `<span>${esc(fact)}</span>`).join('')}</div>
            <p class="movie-plot">${esc(plot)}</p>
            ${genres.length ? `<div class="genre-row">${genres.map((genre) => `<span class="genre-chip">${esc(genre)}</span>`).join('')}</div>` : ''}
            <div class="movie-actions">
              <button class="btn ${inWatchlist ? 'btn-primary' : 'btn-secondary'}" type="button" data-action="discover-toggle-watchlist" aria-pressed="${inWatchlist}">${icon('bookmark')}${inWatchlist ? 'In Watchlist' : 'Add to Watchlist'}</button>
              <button class="btn ${isFavorite ? 'btn-primary' : 'btn-secondary'}" type="button" data-action="discover-toggle-favorite" aria-pressed="${isFavorite}">${icon('heart')}${isFavorite ? 'Favorited' : 'Favorite'}</button>
            </div>
            ${discover.metaError ? `<p class="field-error">${esc(discover.metaError)}</p>` : ''}
          </div>
        </div>
        ${isSeries ? renderEpisodeSection() : ''}
        ${!isSeries || discover.episode ? renderTorrentSection() : ''}
      </div>`
  }

  function renderEpisodeSection () {
    const discover = state.discover
    const meta = discover.meta
    if (!meta) {
      return discover.metaLoading
        ? '<section class="episode-section"><div class="catalog-note"><span class="spinner" aria-hidden="true"></span><span>Loading episodes…</span></div></section>'
        : ''
    }
    if (!meta.videos.length) {
      return '<section class="episode-section"><div class="catalog-note"><span>No episodes are listed for this series.</span></div></section>'
    }

    const seasons = seasonsOf(meta.videos)
    const episodes = episodesOf(meta.videos, discover.season)
    return `
      <section class="episode-section">
        <div class="section-head">
          <h2>Episodes</h2>
          <span class="section-meta">${meta.videos.length} listed</span>
        </div>
        <div class="season-row">
          ${seasons.map((season) => `<button class="catalog-tab${season === discover.season ? ' is-active' : ''}" type="button" data-action="discover-season" data-season="${season}">${season === 0 ? 'Specials' : `Season ${season}`}</button>`).join('')}
        </div>
        <div class="episode-list">${episodes.map(renderEpisodeRow).join('')}</div>
      </section>`
  }

  function renderEpisodeRow (episode) {
    const active = state.discover.episode?.id === episode.id
    const date = episode.released ? formatDate(episode.released) : ''
    return `
      <button class="episode-row${active ? ' is-active' : ''}" type="button" data-action="discover-episode" data-id="${esc(episode.id)}">
        <span class="episode-num">E${String(episode.episode).padStart(2, '0')}</span>
        <span class="episode-name">${esc(episode.name)}</span>
        <span class="episode-date">${esc(date)}</span>
        <span class="episode-cta">${active ? 'Options below' : 'Torrents'}</span>
      </button>`
  }

  function torrentOptionMatches (option) {
    const filters = state.discover.streamFilters
    if (filters.quality && option.quality !== filters.quality) return false
    if (filters.provider === '__none__') {
      if (option.provider) return false
    } else if (filters.provider && option.provider !== filters.provider) {
      return false
    }
    if (filters.minSeeders && Number(option.seeders || 0) < filters.minSeeders) return false
    return true
  }

  function filteredTorrentOptions () {
    return state.discover.streams
      .map((option, index) => ({ option, index }))
      .filter(({ option }) => torrentOptionMatches(option))
  }

  function renderTorrentFilters () {
    const discover = state.discover
    if (!discover.streams.length) return ''
    const filters = discover.streamFilters
    const providers = [...new Set(discover.streams.map((option) => option.provider || ''))]
    providers.sort((a, b) => {
      if (!a) return 1
      if (!b) return -1
      return a.localeCompare(b)
    })
    const hasNone = providers.includes('')
    const active = Boolean(filters.quality || filters.provider || filters.minSeeders)
    return `
      <div class="torrent-filters">
        <div class="catalog-tabs torrent-quality-tabs" role="tablist" aria-label="Quality">
          <button class="catalog-tab${filters.quality === '' ? ' is-active' : ''}" type="button" data-action="discover-stream-quality" data-quality="">All</button>
          ${TORRENT_QUALITIES.map((quality) => `<button class="catalog-tab${filters.quality === quality ? ' is-active' : ''}" type="button" data-action="discover-stream-quality" data-quality="${esc(quality)}">${esc(quality)}</button>`).join('')}
        </div>
        <div class="torrent-filter-selects">
          <label class="torrent-filter">
            <span>Provider</span>
            <select class="settings-select" id="stream-provider-filter">
              <option value="">All providers</option>
              ${providers.filter(Boolean).map((provider) => `<option value="${esc(provider)}"${filters.provider === provider ? ' selected' : ''}>${esc(provider)}</option>`).join('')}
              ${hasNone ? `<option value="__none__"${filters.provider === '__none__' ? ' selected' : ''}>No provider</option>` : ''}
            </select>
          </label>
          <label class="torrent-filter">
            <span>Min seeders</span>
            <select class="settings-select" id="stream-seeders-filter">
              ${TORRENT_SEEDER_FILTERS.map((count) => `<option value="${count}"${Number(filters.minSeeders) === count ? ' selected' : ''}>${count === 0 ? 'Any' : `${count}+`}</option>`).join('')}
            </select>
          </label>
          ${active ? '<button class="btn btn-secondary btn-sm" type="button" data-action="discover-clear-stream-filters">Clear filters</button>' : ''}
        </div>
      </div>`
  }

  function renderTorrentSection () {
    const discover = state.discover
    const filtered = filteredTorrentOptions()
    const count = discover.streamsLoading
      ? 'Searching…'
      : discover.streams.length
        ? (filtered.length === discover.streams.length ? `${discover.streams.length} found` : `${filtered.length} of ${discover.streams.length}`)
        : ''
    return `
      <section class="torrent-options">
        <div class="section-head">
          <h2>Torrent options${discover.streamsLabel ? `<span class="section-label">${esc(discover.streamsLabel)}</span>` : ''}</h2>
          <span class="section-meta">${count}</span>
        </div>
        ${renderTorrentOptions()}
      </section>`
  }

  function renderTorrentOptions () {
    const discover = state.discover
    if (discover.streamsLoading) {
      return '<div class="catalog-note"><span class="spinner" aria-hidden="true"></span><span>Looking for torrents…</span></div>'
    }
    if (discover.streamsError) {
      return `<div class="catalog-note is-error">${icon('alert')}<span>${esc(discover.streamsError)}</span><button class="btn btn-secondary btn-sm" type="button" data-action="discover-retry-streams">${icon('retry')}Retry</button></div>`
    }
    if (discover.streams.length === 0) {
      return '<div class="catalog-note"><span>No torrents found for this title. It may be too obscure, or the index service may be down.</span></div>'
    }
    const filters = renderTorrentFilters()
    const options = filteredTorrentOptions()
    if (options.length === 0) {
      return `${filters}<div class="catalog-note"><span>No torrents match these filters.</span><button class="btn btn-secondary btn-sm" type="button" data-action="discover-clear-stream-filters">Clear filters</button></div>`
    }
    return `${filters}${options.map(({ option, index }) => renderTorrentOption(option, index)).join('')}`
  }

  function discoverEntity () {
    const discover = state.discover
    if (!discover.selected) return null
    if (discover.mediaType === 'anime') {
      return {
        id: discover.meta?.imdbId || null,
        type: discover.meta?.type || 'series',
        title: discover.meta?.name || discover.selected.name,
        poster: discover.meta?.poster || discover.selected.poster
      }
    }
    return {
      id: discover.selected.id,
      type: discover.mediaType,
      title: discover.meta?.name || discover.selected.name,
      poster: discover.meta?.poster || discover.selected.poster
    }
  }

  function renderTorrentOption (option, index) {
    const pending = state.pending.has(`load:${option.key}`)
    const qualityClass = option.quality === '4K'
      ? 'is-4k'
      : option.quality === '1080p'
        ? 'is-1080'
        : option.quality === '720p'
          ? 'is-720'
          : 'is-sd'
    const seedsClass = option.seeders > 0 ? 'has-seeds' : 'is-dead'

    return `
      <article class="torrent-option" data-quality="${esc(option.quality)}" data-provider="${esc(option.provider || '')}">
        <span class="quality-badge ${qualityClass}">${esc(option.quality)}</span>
        <div class="option-main">
          <strong class="option-title" title="${esc(option.fileName || option.releaseName)}">${esc(option.releaseName)}</strong>
          <div class="option-meta">
            ${option.sizeText ? `<span>${esc(option.sizeText)}</span>` : ''}
            ${option.provider ? `<span>${esc(option.provider)}</span>` : ''}
            <span class="option-seeds ${seedsClass}"><i></i>${option.seeders} seeders</span>
          </div>
        </div>
        <div class="option-actions">
          <button class="btn btn-secondary btn-sm" type="button" data-action="load-torrent" data-index="${index}" ${pending ? 'disabled' : ''}>
            ${pending ? 'Loading…' : `${icon('play')}Load`}
          </button>
        </div>
      </article>`
  }

  // ---------------------------------------------------------------- settings

  const THEME_KEY = 'streami-theme'
  const SUBTITLE_LANGUAGE_KEY = 'streami-subtitle-language'
  const REMEMBER_VOLUME_KEY = 'streami-remember-volume'
  const VOLUME_KEY = 'streami-volume'
  const PLAYBACK_RATE_KEY = 'streami-playback-rate'

  function localSetting (key) {
    try { return localStorage.getItem(key) } catch { return null }
  }

  function setLocalSetting (key, value) {
    try { localStorage.setItem(key, value) } catch {}
  }

  function applyTheme (theme, { persist = true } = {}) {
    state.theme = theme === 'night' ? 'night' : 'day'
    document.body.dataset.theme = state.theme
    if (persist) {
      try { localStorage.setItem(THEME_KEY, state.theme) } catch {}
    }
    updateThemeToggle()
  }

  function loadTheme () {
    let saved = 'day'
    try { saved = localStorage.getItem(THEME_KEY) || 'day' } catch {}
    applyTheme(saved, { persist: false })
  }

  function updateThemeToggle () {
    const toggle = document.getElementById('theme-toggle')
    if (!toggle) return
    for (const button of toggle.querySelectorAll('[data-theme]')) {
      button.classList.toggle('is-active', button.dataset.theme === state.theme)
    }
  }

  async function loadAppSettings () {
    try {
      const settings = await invoke('getAppSettings')
      state.settings.addonSettings = settings?.addonSettings && typeof settings.addonSettings === 'object' ? settings.addonSettings : {}
      if (els.closeToTray) els.closeToTray.checked = Boolean(settings?.closeToTray)
      if (els.autoMatchLocal) els.autoMatchLocal.checked = settings?.autoMatchLocal !== false
      if (els.hardwareTranscode) els.hardwareTranscode.checked = settings?.hardwareTranscode !== false
      if (els.maxDownloads && Number.isInteger(settings?.maxActiveDownloads)) {
        els.maxDownloads.value = String(settings.maxActiveDownloads)
      }
      if (els.downloadLimit && Number.isInteger(settings?.downloadLimitKbps)) {
        els.downloadLimit.value = String(settings.downloadLimitKbps)
      }
    } catch {}
    if (els.subtitleLanguage) els.subtitleLanguage.value = localSetting(SUBTITLE_LANGUAGE_KEY) || ''
    if (els.subtitleSize) els.subtitleSize.value = String(subtitleSize())
    if (els.subtitleBackground) els.subtitleBackground.value = String(subtitleBackground())
    if (els.rememberVolume) els.rememberVolume.checked = localSetting(REMEMBER_VOLUME_KEY) !== 'off'
  }

  async function loadCacheInfo () {    const settings = state.settings
    if (settings.loading) return
    settings.loading = true
    settings.dirty = true
    renderSettingsView()
    try {
      settings.info = await invoke('cacheInfo')
      settings.error = null
    } catch (error) {
      settings.error = error.message
    } finally {
      settings.loading = false
      settings.dirty = true
      renderSettingsView()
    }
  }

  async function runClearCache (target) {
    const settings = state.settings
    settings.pending.add(target)
    settings.dirty = true
    renderSettingsView()
    try {
      const keepInfoHash = state.activeStream && !state.activeStream.local ? state.activeStream.infoHash : null
      settings.info = await invoke('clearCache', target, { keepInfoHash })
      showToast('Cache cleared.', 'success')
    } catch (error) {
      showToast(error.message, 'error')
    } finally {
      settings.pending.delete(target)
      settings.dirty = true
      renderSettingsView()
    }
  }

  function renderCacheRow (target, title, detail) {
    const pending = state.settings.pending.has(target)
    return `
      <div class="settings-row">
        <div class="settings-row-text"><strong>${esc(title)}</strong><span class="settings-detail">${esc(detail)}</span></div>
        <button class="btn btn-secondary btn-sm" type="button" data-action="clear-cache" data-target="${target}" ${pending ? 'disabled' : ''}>${pending ? 'Clearing…' : 'Clear'}</button>
      </div>`
  }

  function renderAddonsCard () {
    if (!addonsAvailable()) {
      return '<div class="catalog-note"><span>Addons are not available in this build.</span></div>'
    }
    const addons = state.addons
    if (addons.error) {
      return `<div class="catalog-note is-error">${icon('alert')}<span>${esc(addons.error)}</span><button class="btn btn-secondary btn-sm" type="button" data-action="reload-addons">${icon('retry')}Retry</button></div>`
    }
    const items = addons.items || []
    const rows = items.map((item) => {
      const hosts = Array.isArray(item.permissions?.network) ? item.permissions.network : []
      const permissionText = hosts.length ? `Network: ${hosts.join(', ')}` : 'No network access'
      const summary = addonSettingsSummary(item)
      const hasSettings = Array.isArray(item.settings) && item.settings.length > 0
      return `
        <div class="addon-row">
          <div class="addon-main">
            <strong>${esc(item.name)}${item.version ? ` <span class="addon-version">${esc(item.version)}</span>` : ''}</strong>
            ${item.description ? `<span class="settings-detail">${esc(item.description)}</span>` : ''}
            <span class="addon-perms">${esc(permissionText)}</span>
            ${summary ? `<span class="addon-settings-summary">${esc(summary)}</span>` : ''}
          </div>
          <div class="addon-actions">
            ${hasSettings ? `<button class="btn btn-secondary btn-sm" type="button" data-action="addon-settings" data-id="${esc(item.id)}">${icon('settings')}Settings</button>` : ''}
            <label class="switch" title="Enable addon">
              <input type="checkbox" data-addon-toggle="${esc(item.id)}" ${item.enabled ? 'checked' : ''}>
              <span class="switch-track" aria-hidden="true"></span>
            </label>
            <button class="btn btn-danger-ghost btn-sm" type="button" data-action="remove-addon" data-id="${esc(item.id)}">${icon('trash')}Remove</button>
          </div>
        </div>`
    }).join('')
    return `
      <div class="addon-list">${items.length ? rows : '<div class="catalog-note"><span>No addons installed.</span></div>'}</div>
      <div class="settings-actions">
        <button class="btn btn-secondary btn-sm" type="button" data-action="install-addon">${icon('file-plus')}Install addon</button>
        <button class="btn btn-quiet btn-sm" type="button" data-action="reload-addons">${icon('retry')}Reload</button>
      </div>
      <p class="field-hint">Addons are optional and run sandboxed. Only install addons you trust; network access is limited to the hosts listed in the addon manifest.</p>`
  }

  function renderSettingsView () {
    const settings = state.settings
    settings.dirty = false
    const info = settings.info

    if (!info) {
      const cacheNote = settings.loading
        ? '<div class="catalog-note"><span class="spinner" aria-hidden="true"></span><span>Reading cache…</span></div>'
        : settings.error
          ? `<div class="catalog-note is-error">${icon('alert')}<span>${esc(settings.error)}</span><button class="btn btn-secondary btn-sm" type="button" data-action="reload-cache-info">${icon('retry')}Retry</button></div>`
          : ''
      els.settingsBody.innerHTML = `${cacheNote}
        <div class="settings-grid">
          <section class="settings-card">
            <div class="section-head"><h2>Addons</h2><span class="section-meta">${state.addons.loading ? 'Loading…' : ''}</span></div>
            ${renderAddonsCard()}
          </section>
          ${renderUpdateCard()}
        </div>`
      return
    }

    const version = state.snapshot?.app?.version || ''
    const platform = state.snapshot?.app?.platform || ''

    els.settingsBody.innerHTML = `
      <div class="settings-grid">
        <section class="settings-card">
          <div class="section-head"><h2>Storage</h2></div>
          <div class="settings-row">
            <div class="settings-row-text"><strong>Data folder</strong><code title="${esc(info.dataPath)}">${esc(info.dataPath)}</code></div>
            <button class="btn btn-quiet btn-sm" type="button" data-action="open-data-folder">${icon('folder')}Open</button>
          </div>
          <div class="settings-row">
            <div class="settings-row-text"><strong>Downloads folder</strong><code title="${esc(info.downloadsPath)}">${esc(info.downloadsPath)}</code></div>
            <button class="btn btn-quiet btn-sm" type="button" data-action="open-folder">${icon('folder')}Open</button>
          </div>
        </section>

        <section class="settings-card">
          <div class="section-head"><h2>Cache</h2><span class="section-meta">${settings.loading ? 'Refreshing…' : ''}</span></div>
          ${renderCacheRow('transcode', 'Converted video cache', `${plural(info.transcode.files, 'file')} · ${formatBytes(info.transcode.bytes)}`)}
          ${renderCacheRow('probe', 'Codec probe cache', plural(info.probe.entries, 'entry', 'entries'))}
          ${renderCacheRow('stream', 'Streaming cache', `${plural(info.stream.torrents, 'torrent')} · ${formatBytes(info.stream.bytes)}`)}
          <div class="settings-actions">
            <button class="btn btn-secondary btn-sm" type="button" data-action="clear-cache" data-target="all">Clear all cache</button>
          </div>
          <p class="field-hint">Library files, saved .torrent files and active downloads are never deleted.</p>
        </section>

        <section class="settings-card">
          <div class="section-head"><h2>Addons</h2><span class="section-meta">${state.addons.loading ? 'Loading…' : ''}</span></div>
          ${renderAddonsCard()}
        </section>

        ${renderUpdateCard()}

        <section class="settings-card">
          <div class="section-head"><h2>About</h2></div>
          <div class="settings-row">
            <div class="settings-row-text"><strong>Streami ${esc(version)}</strong><span class="settings-detail">${esc(platform)}</span></div>
          </div>
        </section>
      </div>`
  }

  function scheduleUpdateRender () {
    const update = state.update
    if (update.renderScheduled) return
    update.renderScheduled = true
    const run = () => {
      update.renderScheduled = false
      if (state.view === 'settings') renderSettingsView()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
    else setTimeout(run, 50)
  }

  function updateStatusText () {
    const update = state.update
    const version = state.snapshot?.app?.version || ''
    if (update.installing) {
      if (update.stage === 'downloading') {
        const percent = Number.isFinite(update.percent) ? Math.round(update.percent) : null
        return percent == null ? 'Downloading update…' : `Downloading update… ${percent}%`
      }
      if (update.stage === 'installing') return 'Installing update…'
      if (update.stage === 'restarting') return 'Restarting Streami…'
      return 'Preparing update…'
    }
    if (update.checking) return 'Checking for updates…'
    if (update.error) return update.error
    if (update.info?.available) return `Version ${update.info.version} is available.`
    if (update.info) return `You're on the latest version (${update.info.currentVersion || version}).`
    return version ? `Current version ${version}.` : 'Check for a newer version of Streami.'
  }

  function renderUpdateCard () {
    const update = state.update
    if (api?.platform === 'android') {
      return `
        <section class="settings-card">
          <div class="section-head"><h2>Updates</h2></div>
          <div class="settings-row">
            <div class="settings-row-text"><strong>App updates</strong><span class="settings-detail">Install a new APK to update Streami on Android.</span></div>
          </div>
        </section>`
    }
    const busy = update.checking || update.installing
    const available = Boolean(update.info?.available)
    const buttonLabel = update.installing
      ? (update.stage === 'installing' ? 'Installing…' : update.stage === 'restarting' ? 'Restarting…' : 'Downloading…')
      : update.checking
        ? 'Checking…'
        : available
          ? 'Install update'
          : 'Check for updates'
    const action = available ? 'install-update' : 'check-updates'
    const disabled = busy ? ' disabled' : ''
    const percent = Number.isFinite(update.percent) ? Math.max(0, Math.min(100, update.percent)) : null
    const progress = update.installing && update.stage === 'downloading' && percent != null
      ? `<div class="progress update-progress"><span style="width:${percent}%"></span></div>`
      : ''
    const notes = available && update.info?.body && !update.installing
      ? `<p class="field-hint update-notes">${esc(update.info.body)}</p>`
      : ''
    const errorClass = update.error ? ' is-error' : ''
    return `
      <section class="settings-card">
        <div class="section-head"><h2>Updates</h2></div>
        <div class="settings-row">
          <div class="settings-row-text">
            <strong>App updates</strong>
            <span class="settings-detail${errorClass}">${esc(updateStatusText())}</span>
          </div>
          <button class="btn ${available && !update.installing ? 'btn-primary' : 'btn-secondary'} btn-sm" type="button" data-action="${action}"${disabled}>${esc(buttonLabel)}</button>
        </div>
        ${progress}
        ${notes}
      </section>`
  }

  function notifyAvailableUpdate (info) {
    if (!info?.available || !info.version) return
    try {
      const key = 'streami:update-notified'
      if (localStorage.getItem(key) === info.version) return
      localStorage.setItem(key, info.version)
    } catch {}
    showToast(`Streami ${info.version} is available in Settings.`, 'info')
  }

  async function checkForUpdates ({ silent = false } = {}) {
    const update = state.update
    if (update.checking || update.installing) return
    if (typeof api?.checkForUpdate !== 'function') {
      if (!silent) {
        update.error = 'Updates are not available in this build.'
        renderSettingsView()
      }
      return
    }
    update.checking = true
    update.error = null
    if (!silent) renderSettingsView()
    try {
      const info = await invoke('checkForUpdate')
      update.info = info
      update.error = null
      if (info?.available) {
        if (silent) notifyAvailableUpdate(info)
        else showToast(`Streami ${info.version} is available.`, 'info')
      } else if (!silent) {
        showToast('Streami is up to date.', 'success')
      }
    } catch (error) {
      if (!silent) {
        update.info = null
        update.error = error.message
        showToast(error.message, 'error')
      }
    } finally {
      update.checking = false
      if (state.view === 'settings') renderSettingsView()
    }
  }

  async function installUpdate () {
    const update = state.update
    if (update.installing || update.checking) return
    if (!update.info?.available) {
      await checkForUpdates()
      return
    }
    update.installing = true
    update.stage = 'downloading'
    update.downloaded = 0
    update.total = null
    update.percent = 0
    update.error = null
    renderSettingsView()
    try {
      await invoke('installUpdate')
      update.stage = 'restarting'
      scheduleUpdateRender()
    } catch (error) {
      update.installing = false
      update.stage = null
      update.percent = null
      update.error = error.message
      renderSettingsView()
      showToast(error.message, 'error')
    }
  }

  // ---------------------------------------------------------------- actions

  function setAddBusy (busy) {
    state.addBusy = busy
    els.addButton.disabled = busy
    els.addButtonLabel.textContent = busy ? 'Adding…' : 'Add torrent'
  }

  function setFieldError (message) {
    els.addField.classList.add('has-error')
    els.magnetHint.classList.add('hidden')
    els.magnetError.textContent = message
    els.magnetError.classList.remove('hidden')
  }

  function clearFieldError () {
    els.addField.classList.remove('has-error')
    els.magnetError.textContent = ''
    els.magnetError.classList.add('hidden')
    els.magnetHint.classList.remove('hidden')
  }

  function updateOpenButton () {
    els.openTorrentButton.disabled = state.openBusy
    els.openTorrentButton.innerHTML = state.openBusy
      ? `${icon('file-plus')}Opening…`
      : `${icon('file-plus')}Open .torrent file<span class="shortcut">Ctrl O</span>`
  }

  async function addFromInput () {
    if (state.addBusy) return
    const magnet = els.magnetInput.value.trim()

    if (!magnet) {
      setFieldError('Paste a magnet link first.')
      els.magnetInput.focus()
      return
    }
    if (!/^magnet:\?/i.test(magnet)) {
      setFieldError('That is not a magnet link. It must start with "magnet:?".')
      els.magnetInput.focus()
      return
    }

    clearFieldError()
    setAddBusy(true)
    try {
      const result = await invoke('addMagnet', magnet)
      els.magnetInput.value = ''
      if (result.existing) {
        showToast('This torrent is already open in Stream.', 'info')
      } else {
        // Reveal the new torrent card at the top of Browse.
        state.scrollToTorrent = result.infoHash
        renderBrowseTorrents()
      }
    } catch (error) {
      setFieldError(error.message)
      els.magnetInput.focus()
    } finally {
      setAddBusy(false)
    }
  }

  async function openTorrentFile () {
    if (state.openBusy || state.modal) return
    state.openBusy = true
    updateOpenButton()
    try {
      const result = await invoke('openTorrentFile')
      if (!result.canceled && result.existing) {
        showToast('This torrent is already open in Stream.', 'info')
      }
    } catch (error) {
      showToast(error.message, 'error')
    } finally {
      state.openBusy = false
      updateOpenButton()
    }
  }

  function hasDraggedPayload (event) {
    const types = Array.from(event.dataTransfer?.types || [])
    return types.includes('Files') || types.includes('text/plain') || types.includes('text/uri-list')
  }

  function showDropOverlay () {
    if (!els.dropOverlay) return
    els.dropOverlay.classList.remove('hidden')
    els.dropOverlay.setAttribute('aria-hidden', 'false')
  }

  function hideDropOverlay () {
    if (!els.dropOverlay) return
    els.dropOverlay.classList.add('hidden')
    els.dropOverlay.setAttribute('aria-hidden', 'true')
  }

  function extractMagnet (text) {
    const match = /magnet:\?[^\s"'<>]+/i.exec(String(text || ''))
    return match ? match[0] : ''
  }

  function revealAddedTorrent (infoHash) {
    if (!infoHash) return
    state.scrollToTorrent = infoHash
    if (state.view === 'discover') renderBrowseTorrents()
  }

  async function addDroppedTorrentFiles (files) {
    let added = 0
    let existing = 0
    let lastHash = null
    for (const file of files.slice(0, 10)) {
      if (file.size > 20 * 1024 * 1024) {
        showToast('This .torrent file is too large.', 'error')
        continue
      }
      try {
        const buffer = await file.arrayBuffer()
        const result = await invoke('addTorrentFileBuffer', buffer)
        if (result?.existing) {
          existing += 1
        } else {
          added += 1
          lastHash = result?.infoHash || null
        }
      } catch (error) {
        showToast(error?.message || `Could not add ${file.name}.`, 'error')
      }
    }
    if (lastHash) revealAddedTorrent(lastHash)
    if (added > 0) {
      showToast(added === 1 ? 'Torrent added.' : `${added} torrents added.`, 'success')
    } else if (existing > 0) {
      showToast(existing === 1 ? 'This torrent is already open in Stream.' : 'These torrents are already open in Stream.', 'info')
    }
  }

  async function addDroppedMagnet (magnet, { navigate = false } = {}) {
    const result = await invoke('addMagnet', magnet)
    if (result?.existing) {
      showToast('This torrent is already open in Stream.', 'info')
    } else {
      showToast('Magnet added.', 'success')
    }
    if (navigate && state.view !== 'discover') setView('discover')
    revealAddedTorrent(result?.infoHash)
  }

  async function openExternalMagnet (magnet) {
    const link = extractMagnet(magnet)
    if (!link) return
    await addDroppedMagnet(link, { navigate: true })
  }

  async function handleDrop (event) {
    const transfer = event.dataTransfer
    if (!transfer) return
    const files = Array.from(transfer.files || [])
    const torrentFiles = files.filter((file) => /\.torrent$/i.test(file.name || ''))
    if (torrentFiles.length > 0) {
      await addDroppedTorrentFiles(torrentFiles)
      return
    }
    const text = `${transfer.getData('text/uri-list') || ''}\n${transfer.getData('text/plain') || ''}`.trim()
    const magnet = extractMagnet(text)
    if (magnet) {
      await addDroppedMagnet(magnet)
      return
    }
    if (files.length > 0 || text) showToast('Drop a .torrent file or a magnet link.', 'error')
  }

  function bindDropEvents () {
    window.addEventListener('dragenter', (event) => {
      if (!hasDraggedPayload(event)) return
      event.preventDefault()
      state.dragDepth += 1
      showDropOverlay()
    })

    window.addEventListener('dragover', (event) => {
      event.preventDefault()
      if (!hasDraggedPayload(event)) return
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
      showDropOverlay()
    })

    window.addEventListener('dragleave', (event) => {
      const leftWindow = event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight
      state.dragDepth = leftWindow ? 0 : Math.max(0, state.dragDepth - 1)
      if (state.dragDepth === 0) hideDropOverlay()
    })

    window.addEventListener('drop', (event) => {
      event.preventDefault()
      state.dragDepth = 0
      hideDropOverlay()
      handleDrop(event).catch((error) => {
        showToast(error?.message || 'Could not add the dropped item.', 'error')
      })
    })
  }

  async function openDownloadsFolder () {
    try {
      await invoke('openDownloadsFolder')
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  async function showLibraryItemInFolder (id) {
    try {
      await invoke('showLibraryItemInFolder', id)
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  async function matchLibraryMetadata (id) {
    if (!id || state.matching.has(id)) return
    state.matching.add(id)
    renderLibrary()
    try {
      const result = await invoke('matchLibraryMetadata', id)
      const count = Number(result?.matchedCount) || 1
      const title = result?.entityTitle || result?.title || 'this item'
      showToast(count > 1 ? `Matched ${count} items to "${title}".` : `Matched "${title}".`, 'success')
    } catch (error) {
      showToast(error?.message || 'Could not match metadata.', 'error')
    } finally {
      state.matching.delete(id)
      renderLibrary()
    }
  }

  async function matchAllLibraryMetadata () {
    if (state.matchingAll) return
    state.matchingAll = true
    renderLibrary()
    try {
      const result = await invoke('matchUnmatchedLibraryMetadata')
      const matched = Number(result?.matched) || 0
      const failed = Number(result?.failed) || 0
      if (matched === 0 && failed === 0) {
        showToast('Everything in your Library is already matched.', 'info')
      } else if (failed > 0) {
        showToast(
          `Matched ${plural(matched, 'item')}; ${plural(failed, 'item')} could not be matched.`,
          matched > 0 ? 'success' : 'error'
        )
      } else {
        showToast(`Matched ${plural(matched, 'item')}.`, 'success')
      }
    } catch (error) {
      showToast(error?.message || 'Could not match Library metadata.', 'error')
    } finally {
      state.matchingAll = false
      renderLibrary()
    }
  }

  function renderMetadataMatchModal () {
    const match = state.metadataMatch
    if (!match) return
    const candidates = Array.isArray(match.candidates) ? match.candidates : []
    let body = ''
    if (match.loading) {
      body = '<div class="metadata-match-note"><span class="spinner spinner-xs" aria-hidden="true"></span>Searching for matches…</div>'
    } else if (match.error) {
      body = `<div class="metadata-match-note is-error">${esc(match.error)}</div>`
    } else if (!candidates.length) {
      body = '<div class="metadata-match-note">No matches found for this file name.</div>'
    } else {
      body = `<div class="metadata-match-list">${candidates.map((candidate, index) => {
        const meta = [
          candidate.type === 'series' ? 'Series' : 'Movie',
          candidate.year,
          candidate.rating ? `★ ${candidate.rating}` : ''
        ].filter(Boolean).join(' · ')
        const poster = candidate.poster
          ? `<img src="${esc(candidate.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
          : icon('film')
        return `<button class="metadata-candidate${candidate.current ? ' is-current' : ''}" type="button" data-action="choose-metadata-candidate" data-index="${index}"${match.busy ? ' disabled' : ''}>
          <span class="metadata-candidate-poster">${poster}</span>
          <span class="metadata-candidate-copy"><strong>${esc(candidate.name)}</strong><span>${esc(meta)}</span></span>
          ${candidate.current ? '<span class="metadata-candidate-badge">Current</span>' : ''}
        </button>`
      }).join('')}</div>`
    }
    const clearButton = match.entityId
      ? `<button class="btn btn-quiet btn-sm modal-clear-cache" type="button" data-action="clear-library-metadata" data-id="${esc(match.id)}"${match.busy ? ' disabled' : ''}>Clear match</button>`
      : ''
    const retryButton = match.error
      ? `<button class="btn btn-secondary btn-sm" type="button" data-action="open-metadata-match" data-id="${esc(match.id)}"${match.busy ? ' disabled' : ''}>${icon('retry')}Retry</button>`
      : ''
    els.modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal metadata-match-modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <div class="modal-icon is-neutral">${icon('sparkles')}</div>
          <h2 id="modal-title">Fix match</h2>
          <p class="metadata-match-file">${esc(match.fileName || match.title || '')}</p>
          ${body}
          <div class="modal-actions">
            ${clearButton}
            ${retryButton}
            <button class="btn btn-secondary" type="button" data-action="modal-cancel"${match.busy ? ' disabled' : ''}>Cancel</button>
          </div>
        </div>
      </div>`
  }

  async function openMetadataMatchModal (id) {
    if (!id) return
    const entry = findEntry(id)
    state.metadataMatch = {
      id,
      title: entry?.title || '',
      fileName: entry?.fileName || '',
      entityId: entry?.entityId || null,
      loading: true,
      busy: false,
      error: null,
      candidates: []
    }
    state.modal = { title: 'Fix match', busy: false, onConfirm: async () => {} }
    renderMetadataMatchModal()
    try {
      const result = await invoke('libraryMetadataCandidates', id)
      if (!state.metadataMatch || state.metadataMatch.id !== id) return
      state.metadataMatch.title = result?.title || state.metadataMatch.title
      state.metadataMatch.fileName = result?.fileName || state.metadataMatch.fileName
      state.metadataMatch.entityId = result?.entityId || null
      state.metadataMatch.candidates = Array.isArray(result?.candidates) ? result.candidates : []
      state.metadataMatch.loading = false
      state.metadataMatch.error = null
      renderMetadataMatchModal()
    } catch (error) {
      if (!state.metadataMatch || state.metadataMatch.id !== id) return
      state.metadataMatch.loading = false
      state.metadataMatch.error = error?.message || 'Could not search for matches.'
      renderMetadataMatchModal()
    }
  }

  async function chooseMetadataCandidate (index) {
    const match = state.metadataMatch
    if (!match || match.busy) return
    const candidate = match.candidates[Number(index)]
    if (!candidate) return
    match.busy = true
    if (state.modal) state.modal.busy = true
    renderMetadataMatchModal()
    try {
      const result = await invoke('applyLibraryMetadata', match.id, candidate)
      closeModal()
      const title = result?.entityTitle || candidate.name || 'this item'
      showToast(`Matched "${title}".`, 'success')
    } catch (error) {
      match.busy = false
      if (state.modal) state.modal.busy = false
      renderMetadataMatchModal()
      showToast(error?.message || 'Could not apply that match.', 'error')
    }
  }

  async function clearLibraryMetadata (id) {
    const match = state.metadataMatch
    if (match) {
      if (match.busy) return
      match.busy = true
      if (state.modal) state.modal.busy = true
      renderMetadataMatchModal()
    }
    try {
      const result = await invoke('clearLibraryMetadata', id)
      closeModal()
      showToast(`Cleared match for "${result?.title || 'this item'}".`, 'info')
    } catch (error) {
      if (match) {
        match.busy = false
        if (state.modal) state.modal.busy = false
        renderMetadataMatchModal()
      }
      showToast(error?.message || 'Could not clear the match.', 'error')
    }
  }

  async function startDownload (hash, indices) {
    try {
      await invoke('downloadFiles', hash, indices)
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  async function startDownloadAll (hash) {
    const torrent = findTorrent(hash)
    if (!torrent) return
    if (torrent.filesTruncated && !state.fullTorrentFiles.has(hash)) {
      await loadTorrentFiles(hash)
      if (!state.fullTorrentFiles.has(hash)) return
    }
    const files = torrentFilesFor(findTorrent(hash) || torrent)
    const selected = new Set(torrent.download?.fileIndices || [])
    const saved = new Set(state.snapshot.library.filter((entry) => entry.infoHash === hash).map((entry) => entry.fileIndex))
    const indices = files
      .filter((file) => !selected.has(file.index) && !saved.has(file.index))
      .map((file) => file.index)
    if (indices.length === 0) return
    await startDownload(hash, indices)
  }

  async function pauseDownload (hash) {
    try {
      await invoke('pauseDownload', hash)
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  async function resumeDownload (hash) {
    try {
      await invoke('resumeDownload', hash)
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  async function moveDownloadInQueue (hash, direction) {
    try {
      await invoke('moveDownloadInQueue', hash, direction)
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  function confirmRemoveTorrent (hash) {
    const torrent = findTorrent(hash)
    if (!torrent) return

    const activeDownload = Boolean(torrent.download)
    const title = torrent.download?.title || torrent.name
    const message = activeDownload
      ? `The download for "${title}" will stop and its unfinished files will be removed. Anything already saved in your Library stays.`
      : `"${torrent.name}" will be removed from Stream and unfinished cache data will be deleted.`

    openModal({
      title: activeDownload ? 'Cancel this download?' : 'Remove this torrent?',
      message,
      confirmLabel: activeDownload ? 'Cancel download' : 'Remove torrent',
      cancelLabel: activeDownload ? 'Keep downloading' : 'Keep torrent',
      danger: true,
      onConfirm: async () => {
        await invoke('removeTorrent', hash)
        if (state.activeStream && !state.activeStream.local && state.activeStream.infoHash === hash) {
          closeActiveStream({ silent: true, skipRender: true })
        }
        await refreshState()
        showToast(activeDownload ? 'Download canceled. Unfinished files were removed.' : 'Torrent removed.', 'info')
      }
    })
  }

  function askDeleteLibrary (id) {
    const entry = findEntry(id)
    if (!entry) {
      showToast('This item is no longer in your Library.', 'error')
      return
    }

    const isLocal = entry.source === 'local'
    openModal({
      title: isLocal ? 'Remove from Library?' : 'Delete from Library?',
      message: isLocal
        ? `"${entry.title}" will be removed from Streami. The original file stays on your computer.`
        : `"${entry.title}" will be removed from Streami and deleted from this computer. This cannot be undone.`,
      confirmLabel: isLocal ? 'Remove from Library' : 'Delete file',
      cancelLabel: 'Keep it',
      danger: true,
      onConfirm: async () => {
        await invoke('deleteLibraryItem', id)
        if (state.localPlayback?.id === id) closeLocalPlayback({ release: true })
        await refreshState()
        if (state.view === 'watch') setView('library')
        showToast(isLocal ? `"${entry.title}" was removed from your Library.` : `"${entry.title}" was deleted from your Library.`, 'info')
      }
    })
  }

  async function gotoActiveTorrent (hash) {
    if (state.view !== 'discover') setView('discover')
    requestAnimationFrame(() => {
      const card = els.torrentList.querySelector(`[data-torrent="${CSS.escape(hash)}"]`)
      card?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
  }

  async function handleAction (action, target) {
    switch (action) {
      case 'nav-player':
        setView('player')
        break
      case 'nav-discover':
        setView('discover')
        break
      case 'nav-library':
        setView('library')
        break
      case 'nav-settings':
        setView('settings')
        break
      case 'window-minimize':
        invoke('windowMinimize').catch(() => {})
        break
      case 'window-maximize':
        invoke('windowToggleMaximize').catch(() => {})
        break
      case 'window-close':
        invoke('windowClose').catch(() => {})
        break
      case 'open-torrent':
        await openTorrentFile()
        break
      case 'open-folder':
        await openDownloadsFolder()
        break
      case 'open-data-folder':
        try {
          await invoke('openDataFolder')
        } catch (error) {
          showToast(error.message, 'error')
        }
        break
      case 'stream-file': {
        const hash = target.dataset.hash
        const index = Number(target.dataset.index)
        if (!hash || !Number.isInteger(index)) return
        const key = `stream:${hash}:${index}`
        if (state.pending.has(key)) return
        // The periodic snapshot render replaces this button, so a plain
        // `target.disabled = true` would not survive. Track it in state.
        state.pending.add(key)
        renderCurrentView()
        try {
          await startStream(hash, index)
        } finally {
          state.pending.delete(key)
          renderCurrentView()
        }
        break
      }
      case 'download-file': {
        const hash = target.dataset.hash
        const index = Number(target.dataset.index)
        if (!hash || !Number.isInteger(index)) return
        const key = `download:${hash}:${index}`
        if (state.pending.has(key)) return
        state.pending.add(key)
        renderCurrentView()
        try {
          await startDownload(hash, [index])
        } finally {
          state.pending.delete(key)
          renderCurrentView()
        }
        break
      }
      case 'download-all':
        if (target.dataset.hash) {
          const hash = target.dataset.hash
          const key = `download-all:${hash}`
          if (state.pending.has(key)) return
          state.pending.add(key)
          renderCurrentView()
          try {
            await startDownloadAll(hash)
          } finally {
            state.pending.delete(key)
            renderCurrentView()
          }
        }
        break
      case 'download-current':
        if (state.activeStream && !state.activeStream.local) {
          target.disabled = true
          try {
            await startDownload(state.activeStream.infoHash, [state.activeStream.fileIndex])
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'pause-download':
        if (target.dataset.hash) {
          target.disabled = true
          try {
            await pauseDownload(target.dataset.hash)
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'resume-download':
        if (target.dataset.hash) {
          target.disabled = true
          try {
            await resumeDownload(target.dataset.hash)
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'pause-all-downloads':
        target.disabled = true
        try {
          const result = await invoke('pauseAllDownloads')
          if (result?.paused) showToast(`Paused ${plural(result.paused, 'download')}.`)
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      case 'resume-all-downloads':
        target.disabled = true
        try {
          const result = await invoke('resumeAllDownloads')
          if (result?.resumed) showToast(`Resumed ${plural(result.resumed, 'download')}.`)
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      case 'move-download':
        if (target.dataset.hash && target.dataset.direction) {
          target.disabled = true
          try {
            await moveDownloadInQueue(target.dataset.hash, target.dataset.direction)
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'retry-peers':
        if (target.dataset.hash) {
          target.disabled = true
          try {
            const result = await invoke('retryPeers', target.dataset.hash)
            showToast(result.requested ? 'Asked trackers for peers.' : 'Peers are already connected.')
          } catch (error) {
            showToast(error.message, 'error')
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'retry-download':
        if (target.dataset.hash) {
          target.disabled = true
          try {
            await invoke('retryDownload', target.dataset.hash)
          } catch (error) {
            showToast(error.message, 'error')
          } finally {
            if (target.isConnected) target.disabled = false
          }
        }
        break
      case 'remove-torrent':
        if (target.dataset.hash) confirmRemoveTorrent(target.dataset.hash)
        break
      case 'open-torrent-details':
        if (target.dataset.hash) openTorrentDetailsModal(target.dataset.hash)
        break
      case 'copy-torrent-magnet': {
        const torrent = findTorrent(target.dataset.hash)
        if (!torrent) break
        const copied = await copyText(torrentMagnet(torrent))
        showToast(copied ? 'Magnet link copied.' : 'Could not copy the magnet link.', copied ? 'success' : 'error')
        break
      }
      case 'open-torrent-folder':
        if (!target.dataset.hash) break
        try {
          await invoke('openTorrentFolder', target.dataset.hash)
        } catch (error) {
          showToast(error.message, 'error')
        }
        break
      case 'open-media-info':
        openMediaInfoModal(target.dataset.target === 'local' ? 'local' : 'stream')
        break
      case 'toggle-files': {
        const hash = target.dataset.hash
        if (!hash) return
        if (state.expanded.has(hash)) state.expanded.delete(hash)
        else {
          state.expanded.add(hash)
          const torrent = findTorrent(hash)
          if (torrent?.filesTruncated && !state.fullTorrentFiles.has(hash)) await loadTorrentFiles(hash)
        }
        renderStreamList()
        break
      }
      case 'clear-file-filter': {
        const hash = target.dataset.hash
        if (!hash) break
        updateTorrentFileFilter(hash, '')
        els.torrentList.querySelector(`[data-file-search="${CSS.escape(hash)}"]`)?.focus()
        break
      }
      case 'toggle-series': {
        const key = target.dataset.key
        if (!key) break
        if (state.expandedSeries.has(key)) state.expandedSeries.delete(key)
        else state.expandedSeries.add(key)
        renderLibrary()
        break
      }
      case 'add-local-video': {
        target.disabled = true
        try {
          const result = await invoke('addLocalVideo')
          if (result?.canceled) break
          await refreshState()
          if (result?.id) {
            showToast(
              result.existing ? `"${result.title}" is already in your Library.` : `Added "${result.title}" to your Library.`,
              result.existing ? 'info' : 'success'
            )
            playLocal(result.id)
          }
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      }
      case 'add-local-folder': {
        target.disabled = true
        try {
          const result = await invoke('addLocalFolder')
          if (result?.canceled) break
          await refreshState()
          const added = Number(result?.addedCount) || 0
          const skipped = Number(result?.skippedCount) || 0
          const failed = Number(result?.failedCount) || 0
          if (added === 0 && skipped === 0 && failed === 0) {
            showToast('No video files found in that folder.', 'info')
          } else if (added === 0 && skipped > 0) {
            showToast(`All ${plural(skipped, 'video')} were already in your Library.`, 'info')
          } else if (added > 0 && skipped > 0) {
            showToast(`Added ${plural(added, 'video')}; skipped ${skipped} already in your Library.`, 'success')
          } else if (added > 0) {
            showToast(`Added ${plural(added, 'video')} to your Library.`, 'success')
          } else {
            showToast('Could not import videos from that folder.', 'error')
          }
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      }
      case 'library-filter':
        if (target.dataset.filter) {
          state.libraryView.filter = target.dataset.filter
          renderLibrary()
        }
        break
      case 'library-clear-filters':
        state.libraryView.query = ''
        state.libraryView.filter = 'all'
        renderLibrary()
        break
      case 'toggle-pip':
        await togglePictureInPicture(target.dataset.target === 'local' ? 'local' : 'stream')
        break
      case 'close-player':
        closeActiveStream()
        setView('discover')
        break
      case 'retry-stream':
        retryStream()
        break
      case 'play-local':
        if (target.dataset.id) playLocal(target.dataset.id, { restart: target.dataset.restart === '1' })
        break
      case 'restart-local':
        restartLocalPlayback()
        break
      case 'next-episode': {
        const key = target.dataset.key === 'local' ? 'local' : 'stream'
        const next = nextUpDescriptor(key)
        if (!next) break
        clearNextUp(key)
        if (next.kind === 'library') {
          playLocal(next.id)
        } else if (next.kind === 'torrent') {
          startStream(next.infoHash, next.fileIndex).catch((error) => {
            showToast(error?.message || 'Could not play the next episode.', 'error')
          })
        }
        break
      }
      case 'play-next': {
        const key = target.dataset.key === 'local' ? 'local' : 'stream'
        playNextUp(key)
        break
      }
      case 'cancel-next': {
        const key = target.dataset.key === 'local' ? 'local' : 'stream'
        clearNextUp(key)
        break
      }
      case 'back-library':
        setView('library')
        break
      case 'ask-delete-library':
        if (target.dataset.id) askDeleteLibrary(target.dataset.id)
        break
      case 'show-in-folder':
        if (target.dataset.id) await showLibraryItemInFolder(target.dataset.id)
        break
      case 'match-library':
        if (target.dataset.id) await matchLibraryMetadata(target.dataset.id)
        break
      case 'match-all-library':
        await matchAllLibraryMetadata()
        break
      case 'open-metadata-match':
        if (target.dataset.id) await openMetadataMatchModal(target.dataset.id)
        break
      case 'choose-metadata-candidate':
        await chooseMetadataCandidate(target.dataset.index)
        break
      case 'clear-library-metadata':
        if (target.dataset.id) await clearLibraryMetadata(target.dataset.id)
        break
      case 'ask-delete-current':
        if (state.localPlayback?.id) askDeleteLibrary(state.localPlayback.id)
        break
      case 'goto-torrent':
        if (target.dataset.hash) await gotoActiveTorrent(target.dataset.hash)
        break
      case 'run-subtitle-search':
        await runSubtitleSearch()
        break
      case 'use-subtitle-search': {
        const search = state.subtitleSearch
        if (!search || search.busy) break
        search.query = target.dataset.query || ''
        search.language = target.dataset.language || preferredSubtitleLanguage()
        search.error = null
        renderSubtitleSearchModal()
        await runSubtitleSearch()
        break
      }
      case 'choose-subtitle-result': {
        const search = state.subtitleSearch
        if (!search || search.busy) break
        const index = Number(target.dataset.index)
        const track = Array.isArray(search.results) ? search.results[index] : null
        if (!track) break
        const key = search.key
        closeModal()
        await changeSubtitle(key, track.id)
        break
      }
      case 'clear-subtitle-search-history':
        setLocalSetting(SUBTITLE_SEARCH_HISTORY_KEY, '[]')
        if (state.subtitleSearch) state.subtitleSearch.history = []
        renderSubtitleSearchModal()
        break
      case 'modal-confirm':
        await submitModal()
        break
      case 'modal-cancel':
        if (!state.modal?.busy) closeModal()
        break
      case 'discover-media': {
        const mediaType = target.dataset.media
        if (!mediaType) break
        if (mediaType === state.discover.mediaType && !state.discover.savedView) break
        state.discover.mediaType = mediaType
        els.discoverInput.value = ''
        loadCatalog(state.discover.catalog)
        break
      }
      case 'discover-catalog':
        els.discoverInput.value = ''
        loadCatalog(target.dataset.catalog || 'top')
        break
      case 'discover-genre':
        loadCatalog(state.discover.catalog, { search: state.discover.query, genre: target.dataset.genre || '' })
        break
      case 'discover-load-more':
        await loadMoreCatalog()
        break
      case 'discover-open':
        if (target.dataset.id) openDiscoverTitle(target.dataset.id, target.dataset.media || null)
        break
      case 'discover-saved': {
        const saved = target.dataset.saved
        if (!saved) break
        resetDiscoverDetail(state.discover)
        state.discover.savedView = saved
        markDiscoverDirty()
        break
      }
      case 'discover-toggle-watchlist':
      case 'discover-toggle-favorite': {
        const payload = discoverSavedPayload()
        if (!payload) break
        const list = target.dataset.action === 'discover-toggle-watchlist' ? 'watchlist' : 'favorite'
        target.disabled = true
        try {
          await invoke('toggleSavedTitle', payload, list)
          await refreshState()
          markDiscoverDirty()
          const entry = savedEntryFor(payload)
          const active = Boolean(entry?.[list])
          const label = list === 'watchlist' ? 'Watchlist' : 'Favorites'
          showToast(active ? `Added to ${label}.` : `Removed from ${label}.`, 'success')
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      }
      case 'discover-back':
        closeDiscoverTitle()
        break
      case 'discover-season':
        selectSeason(Number(target.dataset.season))
        break
      case 'discover-episode':
        if (target.dataset.id) selectEpisode(target.dataset.id)
        break
      case 'discover-stream-quality':
        state.discover.streamFilters.quality = target.dataset.quality || ''
        markDiscoverDirty()
        break
      case 'discover-clear-stream-filters':
        state.discover.streamFilters = { quality: '', provider: '', minSeeders: 0 }
        markDiscoverDirty()
        break
      case 'player-file': {
        const hash = target.dataset.hash
        const index = Number(target.dataset.index)
        if (!hash || !Number.isInteger(index)) return
        await startStream(hash, index)
        break
      }
      case 'discover-retry':
        if (state.discover.query) loadCatalog(state.discover.catalog, { search: state.discover.query })
        else loadCatalog(state.discover.catalog)
        break
      case 'discover-retry-streams': {
        const discover = state.discover
        if (!discover.selected) break
        if (discover.mediaType === 'anime') {
          if (discover.episode) {
            const episode = discover.episode
            loadStreamsFor(episode.id, `S${episode.season}E${episode.episode} · ${episode.name}`)
          } else if (discover.meta?.imdbId) {
            loadStreamsFor(discover.meta.imdbId, '')
          }
        } else if (discover.mediaType === 'series' && discover.episode) {
          const episode = discover.episode
          loadStreamsFor(episode.id, `S${episode.season}E${episode.episode} · ${episode.name}`)
        } else if (discover.mediaType === 'movie') {
          loadStreamsFor(discover.selected.id, '')
        }
        break
      }
      case 'load-torrent': {
        const index = Number(target.dataset.index)
        const option = state.discover.streams[index]
        if (!option) return
        const key = `load:${option.key}`
        if (state.pending.has(key)) return
        state.pending.add(key)
        markDiscoverDirty()
        try {
          const entity = discoverEntity()
          const result = await invoke('addMagnet', option.magnet, entity ? { entity } : {})
          showToast(
            result?.existing ? 'This torrent is already open in Stream.' : `Loaded "${option.releaseName}".`,
            result?.existing ? 'info' : 'success'
          )
          // Always go back to the torrent list: it shows the file list with
          // Stream/Download per file and "Download all" for season packs.
          resetDiscoverDetail(state.discover)
          state.scrollToTorrent = option.infoHash
          markDiscoverDirty()
          renderBrowseTorrents()
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          state.pending.delete(key)
          markDiscoverDirty()
        }
        break
      }
      case 'reload-cache-info':
        loadCacheInfo()
        break
      case 'check-updates':
        await checkForUpdates()
        break
      case 'install-update':
        await installUpdate()
        break
      case 'reload-addons':
        loadAddons()
        break
      case 'addon-settings': {
        const id = target.dataset.id
        const item = state.addons.items.find((addon) => addon.id === id)
        if (item) openAddonSettingsModal(item)
        break
      }
      case 'clear-translation-cache': {
        let removed = 0
        try {
          for (let index = localStorage.length - 1; index >= 0; index -= 1) {
            const key = localStorage.key(index)
            if (key && key.startsWith(TRANSLATION_CACHE_PREFIX)) {
              localStorage.removeItem(key)
              removed += 1
            }
          }
        } catch {}
        showToast(removed ? 'Translation cache cleared.' : 'Translation cache is already empty.', 'success')
        break
      }
      case 'install-addon': {
        try {
          const result = await invoke('installAddon')
          if (!result?.canceled) {
            showToast('Addon installed. Review its permissions and enable it.', 'success')
            await loadAddons()
          }
        } catch (error) {
          showToast(error.message, 'error')
        }
        break
      }
      case 'remove-addon': {
        const id = target.dataset.id
        const item = state.addons.items.find((addon) => addon.id === id)
        if (!item) break
        openModal({
          title: `Remove ${item.name}?`,
          message: 'The addon will be deleted from Streami. You can install it again later.',
          confirmLabel: 'Remove',
          onConfirm: async () => {
            const items = await invoke('removeAddon', id)
            state.addons.items = Array.isArray(items) ? items : []
            await syncActiveAddons()
            renderSettingsView()
            showToast('Addon removed.', 'success')
          }
        })
        break
      }
      case 'set-theme':
        if (target.dataset.theme) applyTheme(target.dataset.theme)
        break
      case 'toggle-subtitle-translation': {
        const key = target.dataset.target === 'local' ? 'local' : 'stream'
        const entry = state.subtitles[key]
        if (!entry) break
        if (!hasSubtitleTransformAddon()) {
          showToast('Install and enable a subtitle addon first.', 'info')
          break
        }
        if (!entry.activeVtt) {
          showToast('Choose a subtitle first.', 'info')
          break
        }
        entry.translate = !entry.translate
        entry.translationGeneration = (entry.translationGeneration || 0) + 1
        entry.translationRequested = new Set()
        entry.translationInFlight = false
        entry.translationFailedAt = 0
        entry.translationErrorShown = false
        renderSubtitleBar(key)
        updateSubtitleOverlay(key)
        break
      }
      case 'export-translated-subtitle': {
        const key = target.dataset.target === 'local' ? 'local' : 'stream'
        openExportModal(key)
        break
      }
      case 'export-translated-format': {
        const key = target.dataset.target === 'local' ? 'local' : 'stream'
        const format = target.dataset.format === 'srt' ? 'srt' : 'vtt'
        closeModal()
        await exportTranslatedSubtitle(key, format)
        break
      }
      case 'subtitle-tweak': {
        const kind = target.dataset.kind
        const delta = Number(target.dataset.delta) || 0
        const key = target.closest('#view-player') ? 'stream' : target.closest('#view-watch') ? 'local' : null
        if (kind === 'position') {
          const next = Math.min(40, Math.max(2, subtitlePosition(key) + delta))
          setSubtitlePosition(key, next)
          refreshSubtitleControls()
        } else if (kind === 'sync') {
          const next = Math.round(Math.max(-10, Math.min(10, subtitleSync(key) + delta)) * 10) / 10
          setSubtitleSync(key, next)
          refreshSubtitleControls()
          updateSubtitleOverlay('stream')
          updateSubtitleOverlay('local')
        }
        break
      }
      case 'clear-cache': {
        const cacheTarget = target.dataset.target || 'all'
        if (cacheTarget === 'stream' || cacheTarget === 'all') {
          openModal({
            title: 'Clear cache?',
            message: 'Cached and converted video data will be deleted. Library files, saved .torrent files and active downloads are kept.',
            confirmLabel: 'Clear cache',
            cancelLabel: 'Keep it',
            danger: true,
            onConfirm: () => runClearCache(cacheTarget)
          })
        } else {
          await runClearCache(cacheTarget)
        }
        break
      }
      case 'download-video-subtitle': {
        const entry = state.subtitles.stream
        if (!entry.activeVtt || !entry.target) return
        target.disabled = true
        try {
          const result = await invoke('downloadWithSubtitle', entry.target, {
            vtt: entry.activeVtt,
            language: entry.activeLanguage
          })
          showToast(
            result?.downloading ? 'Video and subtitle are downloading.' : 'Subtitle saved next to the video.',
            'success'
          )
        } catch (error) {
          showToast(error.message, 'error')
        } finally {
          renderSubtitleBar('stream')
        }
        break
      }
      case 'save-subtitle': {        const key = target.dataset.target === 'local' ? 'local' : 'stream'
        const entry = state.subtitles[key]
        if (!entry.activeVtt) return
        const base = String(entry.activeLabel || 'subtitle').replace(/\.[^.]+$/, '')
        try {
          const result = await invoke('saveSubtitleFile', { name: `${base}.vtt`, vtt: entry.activeVtt })
          if (result && !result.canceled) showToast('Subtitle saved.', 'success')
        } catch (error) {
          showToast(error.message, 'error')
        }
        break
      }
      default:
        break
    }
  }

  function isTypingTarget (target) {
    if (!target) return false
    const tag = target.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable
  }

  const MEDIA_SEEK_STEP = 10
  const MEDIA_VOLUME_STEP = 0.1
  const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]
  const DEFAULT_PLAYBACK_RATE = 1

  function activeMediaElement () {
    if (state.view === 'player' && state.activeStream) return els.streamVideo
    if (state.view === 'watch' && state.localPlayback) return els.localVideo
    return document.pictureInPictureElement instanceof HTMLVideoElement ? document.pictureInPictureElement : null
  }

  /**
   * Space: play/pause, Left/Right: seek, Up/Down: volume,
   * [ / ]: slower/faster, 0: reset speed, P: Picture-in-Picture.
   * Returns true when the key was handled.
   */
  function handleMediaKey (event) {
    if (state.modal || event.ctrlKey || event.metaKey || event.altKey) return false
    const video = activeMediaElement()
    if (!video) return false
    // Keys are handled here even when the video is focused: the native
    // controls do not cover M, and preventDefault stops them double-firing.
    if (isTypingTarget(event.target)) return false
    if (event.target instanceof Element && event.target.closest('button, a, select, [contenteditable]')) return false

    switch (event.key) {
      case ' ':
      case 'Spacebar':
        event.preventDefault()
        if (video.paused) video.play().catch(() => {})
        else video.pause()
        return true
      case 'ArrowLeft':
        event.preventDefault()
        video.currentTime = Math.max(0, video.currentTime - MEDIA_SEEK_STEP)
        return true
      case 'ArrowRight': {
        event.preventDefault()
        const duration = Number.isFinite(video.duration) ? video.duration : null
        const next = video.currentTime + MEDIA_SEEK_STEP
        video.currentTime = duration ? Math.max(0, Math.min(duration - 0.25, next)) : next
        return true
      }
      case 'ArrowUp':
        event.preventDefault()
        video.volume = Math.min(1, Math.round((video.volume + MEDIA_VOLUME_STEP) * 10) / 10)
        return true
      case 'ArrowDown':
        event.preventDefault()
        video.volume = Math.max(0, Math.round((video.volume - MEDIA_VOLUME_STEP) * 10) / 10)
        return true
      case 'm':
      case 'M':
        event.preventDefault()
        video.muted = !video.muted
        return true
      case '[':
        event.preventDefault()
        stepPlaybackRate(-1)
        return true
      case ']':
        event.preventDefault()
        stepPlaybackRate(1)
        return true
      case '0':
        event.preventDefault()
        setPlaybackRate(DEFAULT_PLAYBACK_RATE)
        return true
      case 'p':
      case 'P':
        event.preventDefault()
        togglePictureInPicture(video === els.localVideo ? 'local' : 'stream')
        return true
      default:
        return false
    }
  }

  function bindStaticEvents () {
    document.querySelectorAll('.resize-handle').forEach((handle) => {
      handle.addEventListener('mousedown', (event) => {
        if (event.button !== 0) return
        const direction = handle.dataset.resize
        if (!direction || typeof api?.windowStartResize !== 'function') return
        event.preventDefault()
        api.windowStartResize(direction)
      })
    })

    els.addForm.addEventListener('submit', (event) => {
      event.preventDefault()
      addFromInput()
    })

    els.magnetInput.addEventListener('input', () => {
      if (!els.magnetError.classList.contains('hidden')) clearFieldError()
    })

    els.discoverForm.addEventListener('submit', (event) => {
      event.preventDefault()
      const query = els.discoverInput.value.trim()
      if (query) loadCatalog(state.discover.catalog, { search: query })
      else loadCatalog(state.discover.catalog)
    })

    els.librarySearch.addEventListener('input', () => {
      state.libraryView.query = els.librarySearch.value
      renderLibrary()
    })
    els.librarySort.addEventListener('change', () => {
      state.libraryView.sort = els.librarySort.value
      renderLibrary()
    })

    els.streamSubtitleSelect.addEventListener('change', () => changeSubtitle('stream', els.streamSubtitleSelect.value))
    els.localSubtitleSelect.addEventListener('change', () => changeSubtitle('local', els.localSubtitleSelect.value))
    els.streamAudioSelect.addEventListener('change', () => switchAudio(Number(els.streamAudioSelect.value)))
    els.localAudioSelect.addEventListener('change', () => switchLocalAudio(Number(els.localAudioSelect.value)))
    els.streamSpeedSelect.addEventListener('change', () => setPlaybackRate(Number(els.streamSpeedSelect.value)))
    els.localSpeedSelect.addEventListener('change', () => setPlaybackRate(Number(els.localSpeedSelect.value)))

    els.closeToTray.addEventListener('change', async () => {
      const wanted = els.closeToTray.checked
      try {
        const settings = await invoke('setAppSettings', { closeToTray: wanted })
        els.closeToTray.checked = Boolean(settings?.closeToTray)
        if (wanted && !settings?.closeToTray) showToast('The tray is not available on this system.', 'error')
      } catch (error) {
        els.closeToTray.checked = !wanted
        showToast(error.message, 'error')
      }
    })

    els.maxDownloads.addEventListener('change', async () => {
      try {
        const settings = await invoke('setAppSettings', { maxActiveDownloads: Number(els.maxDownloads.value) })
        if (Number.isInteger(settings?.maxActiveDownloads)) els.maxDownloads.value = String(settings.maxActiveDownloads)
      } catch (error) {
        showToast(error.message, 'error')
      }
    })

    els.downloadLimit?.addEventListener('change', async () => {
      try {
        const settings = await invoke('setAppSettings', { downloadLimitKbps: Number(els.downloadLimit.value) })
        if (Number.isInteger(settings?.downloadLimitKbps)) els.downloadLimit.value = String(settings.downloadLimitKbps)
      } catch (error) {
        showToast(error.message, 'error')
      }
    })

    els.autoMatchLocal?.addEventListener('change', async () => {
      const wanted = els.autoMatchLocal.checked
      try {
        const settings = await invoke('setAppSettings', { autoMatchLocal: wanted })
        els.autoMatchLocal.checked = settings?.autoMatchLocal !== false
      } catch (error) {
        els.autoMatchLocal.checked = !wanted
        showToast(error.message, 'error')
      }
    })

    els.hardwareTranscode?.addEventListener('change', async () => {
      const wanted = els.hardwareTranscode.checked
      try {
        const settings = await invoke('setAppSettings', { hardwareTranscode: wanted })
        els.hardwareTranscode.checked = settings?.hardwareTranscode !== false
      } catch (error) {
        els.hardwareTranscode.checked = !wanted
        showToast(error.message, 'error')
      }
    })

    els.subtitleLanguage.addEventListener('change', () => setLocalSetting(SUBTITLE_LANGUAGE_KEY, els.subtitleLanguage.value))
    els.subtitleSize.addEventListener('change', () => {
      setLocalSetting(SUBTITLE_SIZE_KEY, els.subtitleSize.value)
      refreshSubtitleControls()
    })
    els.subtitleBackground.addEventListener('change', () => {
      setLocalSetting(SUBTITLE_BACKGROUND_KEY, els.subtitleBackground.value)
      refreshSubtitleControls()
    })
    els.rememberVolume.addEventListener('change', () => setLocalSetting(REMEMBER_VOLUME_KEY, els.rememberVolume.checked ? 'on' : 'off'))

    document.addEventListener('input', (event) => {
      const target = event.target
      if (!(target instanceof HTMLInputElement) || !target.dataset.fileSearch) return
      updateTorrentFileFilter(target.dataset.fileSearch, target.value)
    })

    document.addEventListener('change', (event) => {
      const target = event.target
      if (!(target instanceof HTMLSelectElement)) return
      if (target.id === 'stream-provider-filter') {
        state.discover.streamFilters.provider = target.value
        markDiscoverDirty()
      } else if (target.id === 'stream-seeders-filter') {
        state.discover.streamFilters.minSeeders = Number(target.value) || 0
        markDiscoverDirty()
      }
    })

    document.addEventListener('change', async (event) => {
      const target = event.target
      if (!(target instanceof HTMLInputElement) || !target.matches('[data-addon-toggle]')) return
      const id = target.dataset.addonToggle
      const item = state.addons.items.find((addon) => addon.id === id)
      if (!item) return
      const enabled = target.checked
      if (enabled) {
        const hosts = Array.isArray(item.permissions?.network) ? item.permissions.network : []
        if (hosts.length) {
          target.checked = false
          openModal({
            title: `Enable ${item.name}?`,
            message: `This addon will be allowed to contact: ${hosts.join(', ')}. Only enable addons you trust.`,
            confirmLabel: 'Enable',
            cancelLabel: 'Cancel',
            danger: false,
            onConfirm: async () => {
              const items = await invoke('setAddonEnabled', id, true)
              state.addons.items = Array.isArray(items) ? items : []
              await syncActiveAddons()
              renderSettingsView()
              showToast(`${item.name} enabled.`, 'success')
            }
          })
          return
        }
      }
      try {
        const items = await invoke('setAddonEnabled', id, enabled)
        state.addons.items = Array.isArray(items) ? items : []
        await syncActiveAddons()
        renderSettingsView()
      } catch (error) {
        target.checked = !enabled
        showToast(error.message, 'error')
      }
    })

    // Remote posters can fail (offline, blocked host); show the fallback art.
    document.addEventListener('error', (event) => {
      const target = event.target
      if (!(target instanceof HTMLImageElement) || !target.matches('img[data-poster]')) return
      target.closest('[data-poster-box]')?.classList.add('is-missing')
      target.remove()
    }, true)

    document.addEventListener('click', (event) => {
      if (event.target instanceof Element && event.target.classList.contains('modal-backdrop')) {
        if (!state.modal?.busy) closeModal()
        return
      }
      const target = event.target instanceof Element ? event.target.closest('[data-action]') : null
      if (!target || target.disabled) return
      handleAction(target.dataset.action, target).catch((error) => {
        showToast(error?.message || 'Something went wrong.', 'error')
      })
    })

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (state.modal && !state.modal.busy) {
          event.preventDefault()
          closeModal()
        } else if (!document.fullscreenElement && document.body.classList.contains('is-player-fullscreen')) {
          setFullscreen(false)
        }
        return
      }

      if (event.key === 'Enter' && state.subtitleSearch && event.target?.closest?.('.subtitle-search-modal')) {
        event.preventDefault()
        runSubtitleSearch()
        return
      }

      if (event.key === 'F11') {
        event.preventDefault()
        toggleFullscreen()
        return
      }

      if (handleMediaKey(event)) return

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
        if (state.modal) return
        event.preventDefault()
        openTorrentFile()
        return
      }

      if (event.key === '/' && !state.modal && state.view === 'discover' && !isTypingTarget(event.target)) {
        event.preventDefault()
        els.magnetInput.focus()
        els.magnetInput.select()
        return
      }

      if (event.key === '/' && !state.modal && state.view === 'library' && !isTypingTarget(event.target)) {
        event.preventDefault()
        els.librarySearch.focus()
        els.librarySearch.select()
        return
      }
    })
    document.addEventListener('fullscreenchange', () => syncFullscreen(Boolean(document.fullscreenElement)))
    window.addEventListener('beforeunload', () => {
      savePlaybackProgress('stream', { force: true })
      savePlaybackProgress('local', { force: true })
      clearTimeout(state.renderTimer)
      clearTimeout(mseUpgradeTimer)
      clearTimeout(androidRectTimer)
      clearNextUp('stream')
      clearNextUp('local')
      mseStop()
    })
  }

  function bindVideoEvents () {
    const streamVideo = els.streamVideo
    for (const event of ['timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'emptied']) {
      els.localVideo.addEventListener(event, () =>
        updateRemaining(els.localVideo, els.localRemaining, state.localPlayback?.duration || els.localVideo.duration))
    }

    // Double-click is the usual way to go fullscreen; route it to the app's
    // working fullscreen instead of the broken native video fullscreen.
    for (const video of [els.streamVideo, els.localVideo]) {
      video.addEventListener('dblclick', (event) => {
        event.preventDefault()
        toggleFullscreen()
      })
      video.addEventListener('volumechange', () => {
        if (localSetting(REMEMBER_VOLUME_KEY) === 'off') return
        setLocalSetting(VOLUME_KEY, String(video.volume))
      })
      for (const event of ['timeupdate', 'seeked', 'play', 'pause', 'ratechange']) {
        video.addEventListener(event, () => updateSubtitleOverlay(video === els.streamVideo ? 'stream' : 'local'))
      }
      video.addEventListener('ratechange', () => syncPlaybackRateControls(video.playbackRate))
      const progressKey = video === els.streamVideo ? 'stream' : 'local'
      video.addEventListener('playing', () => {
        state.playbackProgress[progressKey].started = true
        clearNextUp(progressKey)
      })
      video.addEventListener('timeupdate', () => savePlaybackProgress(progressKey))
      video.addEventListener('pause', () => savePlaybackProgress(progressKey, { force: true }))
      video.addEventListener('seeked', () => {
        if (video.paused) savePlaybackProgress(progressKey, { force: true })
      })
      video.addEventListener('ended', () => {
        clearPlaybackProgress(progressKey)
        handleEnded(progressKey)
      })
      video.addEventListener('enterpictureinpicture', syncPictureInPictureButtons)
      video.addEventListener('leavepictureinpicture', syncPictureInPictureButtons)
      applyRememberedVolume(video)
      applyPlaybackRate(video)
    }

    const showStreamBuffering = (sub) => {
      if (!state.activeStream || state.streamLoaderMode === 'error') return
      if (streamVideo.paused || streamVideo.ended || streamVideo.readyState >= 3) return
      setStreamLoader('buffering', 'Buffering…', sub)
    }

    streamVideo.addEventListener('waiting', () => {
      showStreamBuffering('Waiting for the next pieces from peers.')
    })

    streamVideo.addEventListener('stalled', () => {
      showStreamBuffering('The stream stalled. Waiting for peers to send more pieces.')
    })

    const hideStreamLoader = () => {
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    const hideStreamBuffering = () => {
      if (state.activeStream && state.streamLoaderMode === 'buffering') setStreamLoader('hidden')
    }
    const streamIsPlaying = () => !streamVideo.paused && !streamVideo.ended
    streamVideo.addEventListener('canplay', hideStreamLoader)
    streamVideo.addEventListener('canplaythrough', hideStreamLoader)
    streamVideo.addEventListener('playing', hideStreamLoader)
    streamVideo.addEventListener('timeupdate', () => {
      if (streamIsPlaying()) hideStreamBuffering()
    })
    streamVideo.addEventListener('progress', () => {
      if (streamIsPlaying()) hideStreamBuffering()
    })
    streamVideo.addEventListener('seeked', () => {
      if (streamIsPlaying()) hideStreamBuffering()
    })
    streamVideo.addEventListener('pause', hideStreamBuffering)
    streamVideo.addEventListener('seeking', mseOnSeeking)
    streamVideo.addEventListener('loadedmetadata', () => {
      if (state.activeStream && state.streamLoaderMode === 'buffering') setStreamLoader('hidden')
    })

    streamVideo.addEventListener('error', () => {
      if (!state.activeStream || !streamVideo.getAttribute('src')) return
      if (!streamVideo.error) return
      const current = state.activeStream
      const code = streamVideo.error.code
      if (!current.transcode && !current.local && !current.forceTranscodeTried && (code === 3 || code === 4)) {
        current.forceTranscodeTried = true
        const autoplay = !streamVideo.paused
        const currentTime = Number.isFinite(streamVideo.currentTime) ? streamVideo.currentTime : 0
        const saved = resumeTimeFor(current.playback?.position, current.playback?.duration || current.duration)
        const startTime = currentTime > 0.5 ? currentTime : saved
        invoke('streamFile', current.infoHash, current.fileIndex, {
          audioIndex: current.audioIndex || 0,
          forceTranscode: true
        }).then((result) => {
          if (state.activeStream !== current) return
          state.activeStream = { ...current, ...result, forceTranscodeTried: true }
          state.streamSwitch = { autoplay, startTime }
          state.loadedStreamKey = null
          loadStreamSource(state.activeStream)
          scheduleMseUpgrade(state.activeStream)
          renderPlaybackInfo()
        }).catch(() => {
          if (state.activeStream === current) setStreamLoader('error', 'Playback failed', streamErrorText(streamVideo))
        })
        return
      }
      setStreamLoader('error', 'Playback failed', streamErrorText(streamVideo))
    })

    const localVideo = els.localVideo
    localVideo.addEventListener('seeking', mseOnSeeking)

    const hideLocalLoader = () => {
      if (state.localPlayback && state.localLoaderMode !== 'error') setLocalLoader('hidden')
    }
    const hideLocalBuffering = () => {
      if (state.localPlayback && state.localLoaderMode === 'buffering') setLocalLoader('hidden')
    }
    const localIsPlaying = () => !localVideo.paused && !localVideo.ended
    localVideo.addEventListener('canplay', hideLocalLoader)
    localVideo.addEventListener('canplaythrough', hideLocalLoader)
    localVideo.addEventListener('playing', hideLocalLoader)
    localVideo.addEventListener('timeupdate', () => {
      if (localIsPlaying()) hideLocalBuffering()
    })
    localVideo.addEventListener('progress', () => {
      if (localIsPlaying()) hideLocalBuffering()
    })
    localVideo.addEventListener('seeked', () => {
      if (localIsPlaying()) hideLocalBuffering()
    })
    localVideo.addEventListener('pause', hideLocalBuffering)

    localVideo.addEventListener('waiting', () => {
      if (!state.localPlayback || state.localLoaderMode === 'error') return
      if (localVideo.paused || localVideo.ended || localVideo.readyState >= 3) return
      setLocalLoader('buffering', 'Buffering…', 'Reading the next part of the file from your disk.')
    })

    localVideo.addEventListener('loadedmetadata', () => {
      if (!state.localPlayback) return
      const entry = findEntry(state.localPlayback.id)
      if (entry) updateWatchMeta(entry)
    })

    localVideo.addEventListener('error', () => {
      if (!state.localPlayback || !localVideo.getAttribute('src')) return
      if (!localVideo.error) return
      const code = localVideo.error.code
      const subText = code === 4
        ? 'This video uses a format or codec the built-in player does not support. Try another file.'
        : 'This video could not be read from disk. The file may be missing or damaged.'
      setLocalLoader('error', 'Playback failed', subText)
    })
  }

  function hideBoot () {
    if (!els.boot) return
    els.boot.classList.add('is-done')
    setTimeout(() => els.boot?.remove(), 420)
  }

  async function init () {
    document.body.dataset.platform = api?.platform || ''
    if (typeof api?.windowStartResize === 'function') document.body.classList.add('is-frameless')
    loadTheme()
    refreshSubtitleControls()
    bindStaticEvents()
    bindVideoEvents()
    syncPlaybackRateControls()
    syncPictureInPictureButtons()
    bindDropEvents()
    api?.androidPlayer?.onEvent(handleAndroidPlayerEvent)
    window.__streamiAndroidBack = handleAndroidBack
    window.addEventListener('resize', scheduleAndroidPlayerRect)
    window.visualViewport?.addEventListener('resize', scheduleAndroidPlayerRect)
    els.main?.addEventListener('scroll', scheduleAndroidPlayerRect, { passive: true })
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(scheduleAndroidPlayerRect)
      observer.observe(els.streamVideo)
      observer.observe(els.localVideo)
    }

    if (!api) {
      hideBoot()
      showToast('Streami could not connect to its engine.', 'error')
      return
    }

    api.onState((snapshot) => {
      try {
        applySnapshot(snapshot)
      } catch (error) {
        console.error('[streami] failed to render state', error)
      }
    })

    api.onNotice((notice) => {
      if (notice?.message) showToast(notice.message, notice.kind || 'info')
    })

    if (typeof api.onUpdateProgress === 'function') {
      api.onUpdateProgress((payload) => {
        const update = state.update
        if (!payload || !update.installing) return
        if (typeof payload.stage === 'string') update.stage = payload.stage
        if (Number.isFinite(payload.downloaded)) update.downloaded = payload.downloaded
        if (Number.isFinite(payload.total)) update.total = payload.total
        if (Number.isFinite(payload.percent)) update.percent = payload.percent
        else if (Number.isFinite(update.downloaded) && Number.isFinite(update.total) && update.total > 0) {
          update.percent = (update.downloaded / update.total) * 100
        }
        if (payload.stage === 'installing' || payload.stage === 'restarting') update.percent = 100
        scheduleUpdateRender()
      })
    }

    api.onOpenMagnet((magnet) => {
      openExternalMagnet(magnet).catch((error) => {
        showToast(error?.message || 'Could not add this magnet link.', 'error')
      })
    })

    api.onFullscreen((isFullscreen) => {
      syncFullscreen(Boolean(isFullscreen || document.fullscreenElement))
    })

    let lastError = null
    try {
      // The WebView can finish loading before the Rust setup hook has managed
      // AppState, especially in release builds. Retry briefly instead of
      // leaving the UI without a snapshot.
      for (let attempt = 0; attempt < 100 && !state.snapshot; attempt++) {
        try {
          const snapshot = await invoke('getState')
          applySnapshot(snapshot)
          break
        } catch (error) {
          lastError = error
          if (!/not managed/i.test(error?.message || '')) break
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
      if (state.snapshot) {
        ensureDiscoverLoaded()
      } else {
        showToast(lastError?.message || 'Streami could not load your Library.', 'error')
      }
    } finally {
      hideBoot()
    }
    await loadAppSettings()
    loadAddons().catch(() => {})
    if (api.platform !== 'android' && typeof api.checkForUpdate === 'function') {
      checkForUpdates({ silent: true }).catch(() => {})
    }
  }

  init()
})()
