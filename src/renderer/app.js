(() => {
  'use strict'

  const FILE_PREVIEW_LIMIT = 40
  const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller', 'War', 'Western']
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
    activeStream: null,
    loadedStreamKey: null,
    streamSwitch: null,
    streamLoaderMode: 'hidden',
    localPlayback: null,
    loadedLocalId: null,
    localLoaderMode: 'hidden',
    expanded: new Set(),
    expandedSeries: new Set(),
    fileOrder: new Map(),
    modal: null,
    addBusy: false,
    openBusy: false,
    discover: {
      mediaType: 'movie',
      catalog: 'top',
      genre: '',
      query: '',
      movies: [],
      loading: false,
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
      streamSeq: 0,
      dirty: false
    },
    playerFilesKey: null,
    scrollToTorrent: null,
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
      pending: new Set()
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
    streamSub: byId('stream-sub'),
    streamStats: byId('stream-stats'),
    streamSaveSlot: byId('stream-save-slot'),
    streamSubtitleSelect: byId('stream-subtitle-select'),
    streamSubtitleSave: byId('stream-subtitle-save'),
    streamAudioGroup: byId('stream-audio-group'),
    streamAudioSelect: byId('stream-audio-select'),
    streamSubtitleOverlay: byId('stream-subtitle-overlay'),
    streamDownloadSub: byId('stream-download-sub'),
    playerFiles: byId('player-files'),
    closeToTray: byId('close-to-tray'),
    maxDownloads: byId('max-downloads'),
    subtitleLanguage: byId('subtitle-language'),
    rememberVolume: byId('remember-volume'),
    torrentList: byId('torrent-list'),
    libraryBody: byId('library-body'),
    localVideo: byId('local-video'),
    localRemaining: byId('local-remaining'),
    localSubtitleSelect: byId('local-subtitle-select'),
    localSubtitleSave: byId('local-subtitle-save'),
    localSubtitleOverlay: byId('local-subtitle-overlay'),
    localLoader: byId('local-loader'),
    localSpinner: byId('local-spinner'),
    localLoaderTitle: byId('local-loader-title'),
    localLoaderSub: byId('local-loader-sub'),
    watchTitle: byId('watch-title'),
    watchMeta: byId('watch-meta'),
    toastStack: byId('toast-stack'),
    modalRoot: byId('modal-root'),
    discoverForm: byId('discover-form'),
    discoverInput: byId('discover-input'),
    discoverMedia: byId('discover-media'),
    discoverTabs: byId('discover-tabs'),
    discoverGenres: byId('discover-genres'),
    discoverStatus: byId('discover-status'),
    discoverGrid: byId('discover-grid'),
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
      blobUrl: null,
      online: [],
      onlineLoading: false,
      onlineError: null,
      onlineDefaultId: null,
      onlineLabel: '',
      activeVtt: null,
      activeLabel: '',
      activeLanguage: null,
      cues: [],
      rafId: null,
      userChosen: false,
      autoTried: false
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

  // -------------------------------------------------------------- navigation

  function renderNav () {
    const snapshot = state.snapshot
    if (!snapshot) return

    const torrentCount = snapshot.torrents.length
    const libraryCount = snapshot.library.length

    els.navTorrentCount.textContent = torrentCount > 99 ? '99+' : String(torrentCount)
    els.navTorrentCount.classList.toggle('hidden', torrentCount === 0)
    els.navLibraryCount.textContent = libraryCount > 99 ? '99+' : String(libraryCount)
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

    els.downloadsPath.textContent = snapshot.app.downloadsDir
    els.downloadsPath.title = snapshot.app.downloadsDir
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

  function setView (next) {
    if (state.view === next) {
      renderCurrentView()
      return
    }

    const previous = state.view
    state.view = next

    if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)

    if (previous === 'player' && next !== 'player') {
      pauseVideo(els.streamVideo)
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    if (previous === 'watch' && next !== 'watch') {
      closeLocalPlayback({ release: true })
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
    }

    if (next === 'player') {
      els.playbackZone.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
  }

  // Snapshots arrive every 500 ms while a torrent session exists. Rendering
  // is coalesced while media is playing so DOM rebuilds cannot stutter it.
  const PLAYBACK_RENDER_INTERVAL = 1500

  function isPlaybackActive () {
    const streamPlaying = Boolean(
      state.activeStream &&
      state.view === 'player' &&
      !els.streamVideo.paused &&
      !els.streamVideo.ended
    )
    const localPlaying = Boolean(
      state.localPlayback &&
      state.view === 'watch' &&
      !els.localVideo.paused &&
      !els.localVideo.ended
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

    reconcileStream(snapshot)
    reconcileLocal(snapshot)
    renderNav()
    renderCurrentView()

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
    document.body.classList.toggle('is-player-fullscreen', Boolean(active))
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

    mseStop()
    pauseVideo(video)
    video.removeAttribute('src')
    video.load()

    if (stream.local) {
      setStreamLoader('loading', 'Opening saved video…', 'Loading from your Library.')
    } else if (stream.videoTranscode) {
      setStreamLoader('loading', 'Preparing video…', 'Converting the video for the built-in player. This can take longer on slower computers.')
    } else if (stream.transcode) {
      setStreamLoader('loading', 'Preparing audio…', `Converting ${String(stream.audioCodec || 'unsupported').toUpperCase()} audio to AAC for the built-in player.`)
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
    clearTimeout(mseUpgradeTimer)
    if (!stream || stream.local || !stream.transcode || stream.duration || attempt > 6) return

    mseUpgradeTimer = setTimeout(async () => {
      const current = state.activeStream
      if (!current || current.infoHash !== stream.infoHash || current.fileIndex !== stream.fileIndex) return
      try {
        // The first probe timed out. Playback has cached the header pieces by
        // now, so probing again usually succeeds and enables MSE.
        const result = await invoke('streamFile', stream.infoHash, stream.fileIndex, { audioIndex: stream.audioIndex || 0 })
        if (!result || !canPlayWithMse(result)) {
          scheduleMseUpgrade(stream, attempt + 1)
          return
        }
        const video = els.streamVideo
        const autoplay = !video.paused
        const startTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
        state.activeStream = { ...current, ...result }
        state.streamSwitch = { autoplay, startTime }
        state.loadedStreamKey = `${state.activeStream.infoHash}:${state.activeStream.fileIndex}:${state.activeStream.url}`
        loadStreamSource(state.activeStream)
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

    mediaSource.addEventListener('sourceopen', () => {
      if (generation !== mse.generation || !mse.active) return
      mseFetch(generation, startTime).catch((error) => {
        if (generation !== mse.generation || !mse.active) return
        console.error('[streami] MSE playback failed, falling back', error)
        mseFallback(stream, autoplay, video)
      })
    }, { once: true })
  }

  function mseFallback (stream, autoplay, video) {
    mseStop()
    video.src = stream.url
    video.load()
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

    els.playbackZone.classList.remove('hidden')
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
  }

  function renderPendingPlayback () {
    const pending = state.pendingStream
    els.playbackZone.classList.remove('hidden')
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

    els.streamTitle.textContent = stream.title
    els.streamTitle.title = stream.title
    const ext = extOf(stream.fileName) || 'VIDEO'
    const subParts = [ext, formatBytes(stream.size)]
    if (stream.local) subParts.push('Saved in Library')
    else if (torrent?.download?.status === 'paused') subParts.push('Download paused')
    else if (stream.transcode) subParts.push(`${String(stream.audioCodec || 'Audio').toUpperCase()} → AAC · seeking limited`)
    else subParts.push('Streaming from torrent')
    els.streamSub.textContent = subParts.join(' · ')

    const stats = []
    if (torrent) {
      stats.push(plural(torrent.peers || 0, 'peer'))
      stats.push(`↓ ${formatSpeed(torrent.speed || 0)}`)
    }
    els.streamStats.textContent = stats.join(' · ')

    if (stream.local) {
      setHtmlIfChanged(els.streamSaveSlot, `<span class="saved-state is-done">${icon('check')}In your Library</span>`)
      return
    }

    const download = torrent?.download
    if (download && download.fileIndices.includes(stream.fileIndex)) {
      const file = torrent.files.find((item) => item.index === stream.fileIndex)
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
        els.playbackZone.classList.remove('hidden')
        const playPromise = els.streamVideo.play()
        if (playPromise?.catch) playPromise.catch(() => {})
        renderPlaybackInfo()
        return
      }

      state.activeStream = { ...stream, local: false }
      state.loadedStreamKey = null
      state.streamSwitch = { autoplay: true, startTime: 0 }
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
    const currentTime = Number.isFinite(els.streamVideo.currentTime) ? els.streamVideo.currentTime : 0
    state.streamSwitch = { autoplay: true, startTime: currentTime > 0.5 ? currentTime : 0 }
    state.loadedStreamKey = null
    loadStreamSource(state.activeStream)
    state.loadedStreamKey = `${state.activeStream.infoHash}:${state.activeStream.fileIndex}:${state.activeStream.url}`
    renderPlaybackInfo()
  }

  function closeActiveStream ({ silent = false, skipRender = false } = {}) {
    // Stop everything the player page started: media elements, the MSE fetch
    // (which closes the transcode response and kills ffmpeg), timers, subtitle
    // tracks and pending selections.
    pauseVideo(els.streamVideo)
    mseStop()
    clearTimeout(mseUpgradeTimer)
    if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)
    els.streamVideo.removeAttribute('src')
    els.streamVideo.load()
    state.activeStream = null
    state.pendingStream = null
    state.playerFilesKey = null
    state.streamGeneration += 1
    state.loadedStreamKey = null
    state.streamSwitch = null
    els.playerFiles.innerHTML = ''
    els.streamAudioGroup.classList.add('hidden')
    els.streamAudioSelect.innerHTML = ''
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
        const resumeTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
        const wasPlaying = !video.paused && !video.ended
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
    const file = torrent?.files?.find((item) => item.index === stream.fileIndex)

    if (torrent && torrent.status !== 'error' && file) return

    // The download finished, so the active torrent became a Library item.
    const entry = snapshot.library.find((item) => item.infoHash === stream.infoHash && item.fileIndex === stream.fileIndex)
    if (entry && entry.url) {
      const resumeTime = Number.isFinite(video.currentTime) ? video.currentTime : 0
      const wasPlaying = !video.paused && !video.ended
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
    const files = (torrent?.files || [])
      .filter((file) => file.isVideo || file.isAudio)
      .sort((a, b) => FILE_NAME_COLLATOR.compare(a.name, b.name))

    if (!torrent || files.length < 2) {
      state.playerFilesKey = null
      els.playerFiles.innerHTML = ''
      return
    }

    // This renders on every snapshot tick; skip when nothing visible changed.
    const key = `${stream.infoHash}:${stream.fileIndex}:${files.map((file) => `${file.index}-${file.done ? 'done' : Math.floor(clamp01(file.progress) * 10)}`).join(',')}`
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
    return `
      <button class="episode-row${active ? ' is-active' : ''}" type="button" data-action="player-file" data-hash="${esc(stream.infoHash)}" data-index="${file.index}">
        <span class="episode-num">${String(position + 1).padStart(2, '0')}</span>
        <span class="episode-name" title="${esc(file.path || file.name)}">${esc(file.name)}</span>
        <span class="episode-date">${esc(formatBytes(file.length))}</span>
        <span class="episode-cta">${active ? 'Playing' : file.done ? 'Play' : `${Math.round(clamp01(file.progress) * 100)}%`}</span>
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

  function renderStreamList () {
    const torrents = state.snapshot.torrents
    if (torrents.length === 0) {
      updateListHtml(els.torrentList, '')
      return
    }
    updateListHtml(els.torrentList, torrents.map(renderTorrentCard).join(''))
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
          <div class="torrent-head-actions">${removeTorrentButton(torrent)}</div>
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
          <div class="torrent-head-actions">${removeTorrentButton(torrent)}</div>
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

  function renderReadyCard (torrent) {
    const download = torrent.download
    const selectedSet = new Set(download?.fileIndices || [])
    const savedSet = new Set(state.snapshot.library.filter((entry) => entry.infoHash === torrent.infoHash).map((entry) => entry.fileIndex))
    const paused = download?.status === 'paused'
    const failed = download?.status === 'error'
    const expanded = state.expanded.has(torrent.infoHash)

    // Torrent metadata and file indices stay fixed for the session.
    let order = state.fileOrder.get(torrent.infoHash)
    if (!order) {
      order = [...torrent.files].sort((a, b) =>
        fileDisplayRank(a) - fileDisplayRank(b) || a.index - b.index
      ).map((file) => file.index)
      state.fileOrder.set(torrent.infoHash, order)
    }
    const playingIndex = state.activeStream && !state.activeStream.local &&
      state.activeStream.infoHash === torrent.infoHash ? state.activeStream.fileIndex : null
    const ordered = playingIndex == null ? order : [playingIndex, ...order.filter((index) => index !== playingIndex)]
    const visibleFiles = (expanded ? ordered : ordered.slice(0, FILE_PREVIEW_LIMIT))
      .map((index) => torrent.files[index]).filter(Boolean)

    const videoCount = torrent.files.filter((file) => file.isVideo).length
    const metaParts = [plural(torrent.files.length, 'file'), formatBytes(torrent.totalLength)]
    if (videoCount > 0) metaParts.push(plural(videoCount, 'video'))

    let statusPill = '<span class="status-pill is-ready"><span class="pill-dot"></span>Ready</span>'
    if (download) {
      if (failed) statusPill = '<span class="status-pill is-error"><span class="pill-dot"></span>Failed</span>'
      else if (paused) statusPill = '<span class="status-pill is-paused"><span class="pill-dot"></span>Paused</span>'
      else if (download.status === 'queued') statusPill = '<span class="status-pill is-paused"><span class="pill-dot"></span>Queued</span>'
      else if (download.progress >= 1) statusPill = '<span class="status-pill is-downloading"><span class="pill-dot"></span>Finishing</span>'
      else statusPill = '<span class="status-pill is-downloading"><span class="pill-dot"></span>Downloading</span>'
    }

    const missingCount = torrent.files.filter((file) => !selectedSet.has(file.index) && !savedSet.has(file.index)).length
    const canDownloadAll = missingCount > 0 && !paused && !failed

    const rows = visibleFiles.map((file) => renderFileRow(torrent, file, { selectedSet, savedSet, paused, failed })).join('')
    const hiddenCount = torrent.files.length - visibleFiles.length
    let moreButton = ''
    if (torrent.files.length > FILE_PREVIEW_LIMIT) {
      const label = expanded ? 'Show fewer files' : `Show ${hiddenCount} more ${hiddenCount === 1 ? 'file' : 'files'}`
      moreButton = `<button class="show-more" type="button" data-action="toggle-files" data-hash="${esc(torrent.infoHash)}">${icon('chevron-down')}${esc(label)}</button>`
    }

    const downloadAllPending = state.pending.has(`download-all:${torrent.infoHash}`)
    const downloadAllButton = canDownloadAll
      ? `<button class="btn btn-secondary btn-sm" type="button" data-action="download-all" data-hash="${esc(torrent.infoHash)}" ${downloadAllPending ? 'disabled' : ''}>${icon('download')}${downloadAllPending ? 'Starting…' : 'Download all'}</button>`
      : ''

    const fileSection = torrent.files.length > 0
      ? `<div class="file-list">${rows}${moreButton}</div>`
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
      stats.push(`<span>${download.queuePosition ? `Queue #${download.queuePosition}` : 'Queued'}</span>`)
    }

    let note
    if (status === 'paused') note = 'Saved data is kept. Resume when you are ready.'
    else if (status === 'error') note = 'The torrent stopped. Retry, or remove it and add the torrent again.'
    else if (status === 'queued') note = 'Starts automatically when an active download finishes.'
    else if (!torrent.peers && torrent.peerRetryAt) note = 'Waiting for connected peers. You can retry discovery after the cooldown.'
    else note = 'Keep Streami open until this finishes. You can keep streaming meanwhile.'

    const sizeText = download.totalLength > 0
      ? `${plural(download.fileCount, 'file')} · ${formatBytes(download.downloadedBytes)} of ${formatBytes(download.totalLength)}`
      : plural(download.fileCount, 'file')

    const buttons = []
    if (status === 'paused') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="resume-download" data-hash="${esc(torrent.infoHash)}">${icon('play')}Resume</button>`)
    } else if (status === 'downloading') {
      buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="pause-download" data-hash="${esc(torrent.infoHash)}">${icon('pause')}Pause</button>`)
    } else if (status === 'error') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="retry-download" data-hash="${esc(torrent.infoHash)}">${icon('retry')}Retry</button>`)
    }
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

  function renderLibrary () {
    const snapshot = state.snapshot
    const downloads = snapshot.torrents.filter((torrent) => torrent.download)
    const library = snapshot.library

    let html = ''

    if (downloads.length > 0) {
      html += `
        <section class="library-section">
          <div class="section-head">
            <h2>Downloading</h2>
            <span class="section-meta">${esc(plural(downloads.length, 'download'))}</span>
          </div>
          <div class="library-downloads">${downloads.map(renderLibraryDownloadCard).join('')}</div>
        </section>`
    }

    if (library.length > 0) {
      const groups = groupLibrary(library)
      const totalSize = library.reduce((sum, entry) => sum + (entry.size || 0), 0)
      html += `
        <section class="library-section">
          <div class="section-head">
            <h2>Saved</h2>
            <span class="section-meta">${esc(plural(groups.length, 'title'))} · ${esc(plural(library.length, 'file'))} · ${esc(formatBytes(totalSize))}</span>
          </div>
          <div class="library-grid">${groups.map(renderLibraryGroup).join('')}</div>
        </section>`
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
      statsText = `Waiting for a free slot${download.queuePosition ? ` · #${download.queuePosition}` : ''}`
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
    } else if (torrent.ready && status === 'downloading') {
      buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="pause-download" data-hash="${esc(torrent.infoHash)}">${icon('pause')}Pause</button>`)
    } else if (torrent.ready && status === 'error') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="retry-download" data-hash="${esc(torrent.infoHash)}">${icon('retry')}Retry</button>`)
    }
    buttons.push(peerRetryButton(torrent))
    buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="goto-torrent" data-hash="${esc(torrent.infoHash)}">View</button>`)
    buttons.push(`<button class="icon-btn danger-hover" type="button" data-action="remove-torrent" data-hash="${esc(torrent.infoHash)}" title="Cancel download" aria-label="Cancel download">${icon('trash')}</button>`)

    const metaParts = [plural(download.fileCount, 'file')]
    if (download.totalLength > 0) metaParts.push(`${formatBytes(download.totalLength)} total`)

    return `
      <article class="dl-card">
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
          poster: entry.posterUrl || null,
          isSeries: entry.entityType === 'series' || Boolean(episode),
          entries: [],
          addedAt: entry.addedAt
        }
        groups.set(key, group)
      }

      if (entry.entityTitle) group.title = entry.entityTitle
      if (entry.posterUrl) group.poster = entry.posterUrl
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
          <div class="library-meta"><span>${esc(plural(group.entries.length, 'episode'))}</span><span>${esc(formatBytes(totalSize))}</span></div>
        </div>
        <div class="series-episodes${expanded ? '' : ' hidden'}">${group.entries.map(renderSeriesEpisode).join('')}</div>
      </article>`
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
          <button class="icon-btn danger-hover" type="button" data-action="ask-delete-library" data-id="${esc(entry.id)}" title="Delete episode" aria-label="Delete ${esc(entry.title)}">${icon('trash')}</button>
        </div>
      </div>`
  }

  function renderLibraryCard (entry) {
    const playable = Boolean(entry.canPlay && entry.url)
    const coverIcon = entry.mediaType === 'video' ? 'film' : 'file'
    const poster = entry.posterUrl
      ? `<img class="library-poster" data-poster src="${esc(entry.posterUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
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
          <div class="library-meta"><span>${esc(formatBytes(entry.size))}</span><span>${esc(formatDate(entry.addedAt))}</span></div>
        </div>
        <button class="icon-btn library-del" type="button" data-action="ask-delete-library" data-id="${esc(entry.id)}" title="Delete from Library" aria-label="Delete ${esc(entry.title)}">${icon('trash')}</button>
      </article>`
  }

  // ------------------------------------------------------------- local watch

  function playLocal (id) {
    const entry = findEntry(id)
    if (!entry) {
      showToast('This video is no longer in your Library.', 'error')
      return
    }
    if (!entry.url || !entry.canPlay) {
      showToast('This file cannot play in the built-in player. The file may use an unsupported format.', 'error')
      return
    }
    state.localPlayback = { id: entry.id }
    setView('watch')
  }

  function closeLocalPlayback ({ release = false } = {}) {
    pauseVideo(els.localVideo)
    if (release) {
      if (state.mse.video === els.localVideo) mseStop()
      if (document.body.classList.contains('is-player-fullscreen')) setFullscreen(false)
      els.localVideo.removeAttribute('src')
      els.localVideo.load()
      state.loadedLocalId = null
      state.localPlayback = null
      resetSubtitles('local')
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

  function loadLocalVideo (entry) {
    state.loadedLocalId = entry.id
    const video = els.localVideo
    if (state.mse.active && state.mse.video !== video) {
      mseStop()
      state.loadedStreamKey = null
    }
    pauseVideo(video)
    video.removeAttribute('src')
    video.load()
    setLocalLoader('loading', 'Opening video…', 'Loading from your disk.')
    setSubtitleTarget('local', { kind: 'library', id: entry.id }, entry.fileName, entry.entityId ? { imdbId: entry.entityId, imdbType: entry.entityType } : {})
    const playback = state.localPlayback
    const start = (info) => {
      if (state.localPlayback !== playback) return
      playback.duration = info?.duration || null
      if (playback.duration) {
        updateRemaining(video, els.localRemaining, playback.duration)
        updateWatchMeta(entry)
      }
      if (info?.transcode && playback.duration && typeof window.MediaSource === 'function') {
        mseStart({ url: entry.url, duration: playback.duration }, { video })
      } else {
        mseFallback({ url: entry.url }, true, video)
      }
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
    els.watchMeta.textContent = parts.join(' · ')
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

    els.watchTitle.textContent = entry.title
    els.watchTitle.title = entry.fileName
    updateWatchMeta(entry)
  }

  function reconcileLocal (snapshot) {
    if (!state.localPlayback) return
    const entry = snapshot.library.find((item) => item.id === state.localPlayback.id)
    if (entry && entry.canPlay && entry.url) return
    closeLocalPlayback({ release: true })
    if (state.view === 'watch') setView('library')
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

    options.push('<option value="__open__">Open subtitle file…</option>')

    select.innerHTML = options.join('')
    select.value = entry.activeId || 'off'
    if (!select.value) select.value = 'off'
    select.disabled = entry.loading

    const save = key === 'stream' ? els.streamSubtitleSave : els.localSubtitleSave
    if (save) save.disabled = !entry.activeVtt
    if (key === 'stream' && els.streamDownloadSub) {
      els.streamDownloadSub.disabled = !(entry.activeVtt && entry.target)
      els.streamDownloadSub.title = entry.activeVtt
        ? 'Download the video and the selected subtitle'
        : 'Choose a subtitle to download it with the video'
    }
  }

  function clearSubtitleTrack (key) {
    const entry = state.subtitles[key]
    const video = subtitleVideo(key)
    if (entry.rafId) cancelAnimationFrame(entry.rafId)
    entry.rafId = null
    for (const track of [...video.querySelectorAll('track')]) track.remove()
    if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl)
    entry.blobUrl = null
    entry.cues = []
    entry.activeVtt = null
    entry.activeLabel = ''
    entry.activeLanguage = null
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
    entry.loading = true
    renderSubtitleBar(key)
    try {
      const tracks = await invoke('listSubtitles', target)
      if (entry.target !== target) return
      entry.tracks = Array.isArray(tracks) ? tracks : []
    } catch (error) {
      if (entry.target !== target) return
      entry.error = error.message
    } finally {
      if (entry.target === target) {
        entry.loading = false
        renderSubtitleBar(key)
        maybeAutoSelectSubtitle(key)
      }
    }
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

  async function searchOnlineSubtitles (key, hint, onlineHints = {}) {
    const entry = state.subtitles[key]
    const target = entry.target
    if (!target) return
    entry.onlineLoading = true
    renderSubtitleBar(key)
    try {
      const result = await invoke('searchOnlineSubtitles', target, {
        hint,
        preferredLanguage: preferredSubtitleLanguage(),
        ...onlineHints
      })
      if (entry.target !== target) return
      entry.online = Array.isArray(result?.tracks) ? result.tracks : []
      entry.onlineDefaultId = result?.defaultId || null
      entry.onlineLabel = result?.resolvedTitle || ''
    } catch (error) {
      if (entry.target !== target) return
      entry.onlineError = error.message
    } finally {
      if (entry.target === target) {
        entry.onlineLoading = false
        renderSubtitleBar(key)
        maybeAutoSelectSubtitle(key)
      }
    }
  }

  // The first suitable subtitle is applied automatically: a sidecar in the
  // user's language wins over the scored online result. Any manual choice
  // stops this from happening again for the current playback.
  function maybeAutoSelectSubtitle (key) {
    const entry = state.subtitles[key]
    if (entry.userChosen || entry.autoTried || entry.activeId) return
    const preferred = preferredSubtitleLanguage()
    const localMatch = entry.tracks.find((track) => track.id.startsWith('sidecar:') && track.language === preferred)
    const candidate = localMatch?.id || entry.onlineDefaultId
    if (!candidate) return
    entry.autoTried = true
    changeSubtitle(key, candidate, { auto: true })
  }

  const SUBTITLE_POSITION_KEY = 'streami-subtitle-position'
  const SUBTITLE_SYNC_KEY = 'streami-subtitle-sync'

  function subtitlePosition () {
    const value = Number(localSetting(SUBTITLE_POSITION_KEY))
    return Number.isFinite(value) && value >= 2 && value <= 40 ? value : 10
  }

  function subtitleSync () {
    const value = Number(localSetting(SUBTITLE_SYNC_KEY))
    return Number.isFinite(value) && Math.abs(value) <= 10 ? value : 0
  }

  function subtitleOverlay (key) {
    return key === 'stream' ? els.streamSubtitleOverlay : els.localSubtitleOverlay
  }

  function refreshSubtitleControls () {
    const position = subtitlePosition()
    const offset = subtitleSync()
    for (const node of document.querySelectorAll('.subtitle-position-value')) node.textContent = `${position}%`
    for (const node of document.querySelectorAll('.subtitle-sync-value')) {
      node.textContent = `${offset > 0 ? '+' : ''}${offset.toFixed(1)}s`
    }
    for (const overlay of document.querySelectorAll('.subtitle-overlay')) overlay.style.bottom = `${position}%`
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
      if (cueText && end > start) cues.push({ start, end, text: cueText })
    }
    return cues.sort((a, b) => a.start - b.start)
  }

  function updateSubtitleOverlay (key) {
    const entry = state.subtitles[key]
    const overlay = subtitleOverlay(key)
    if (!entry || !overlay) return

    if (entry.cues.length === 0) {
      if (overlay.textContent) overlay.textContent = ''
      return
    }

    const video = subtitleVideo(key)
    // Positive sync delays subtitles (they were appearing early).
    const time = video.currentTime - subtitleSync()
    let text = ''
    for (const cue of entry.cues) {
      if (cue.start > time) break
      if (time <= cue.end) {
        text = cue.text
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
    updateSubtitleOverlay(key)
  }

  async function changeSubtitle (key, value, { auto = false } = {}) {
    const entry = state.subtitles[key]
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

    if (value === 'off') {
      clearSubtitleTrack(key)
      entry.activeId = null
      renderSubtitleBar(key)
      return
    }

    if (!entry.target) return
    entry.loading = true
    renderSubtitleBar(key)
    try {
      const result = await invoke('loadSubtitle', entry.target, value)
      attachSubtitleTrack(key, result)
      entry.activeId = value
    } catch (error) {
      showToast(error.message, 'error')
    } finally {
      entry.loading = false
      renderSubtitleBar(key)
    }
  }

  function renderAudioTracks () {
    const group = els.streamAudioGroup
    if (!group) return
    const stream = state.activeStream
    const tracks = Array.isArray(stream?.audios) ? stream.audios : []
    const show = Boolean(stream && stream.transcode && tracks.length > 1)
    group.classList.toggle('hidden', !show)
    if (!show) {
      els.streamAudioSelect.innerHTML = ''
      return
    }
    els.streamAudioSelect.innerHTML = tracks
      .map((track) => `<option value="${track.ordinal}"${track.ordinal === (stream.audioIndex || 0) ? ' selected' : ''}>${esc(track.label)}</option>`)
      .join('')
  }

  async function switchAudio (audioIndex) {
    const current = state.activeStream
    if (!current || current.local) return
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
      const label = result.audios?.find((track) => track.ordinal === audioIndex)?.label || 'default'
      showToast(`Audio: ${label}`, 'info')
    } catch (error) {
      showToast(error.message, 'error')
    }
  }

  // ------------------------------------------------------------------ browse

  const FILE_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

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
    discover.titleSeq += 1
    discover.streamSeq += 1
  }

  async function loadCatalog (catalogId = state.discover.catalog, { search = '', genre = state.discover.genre } = {}) {
    const discover = state.discover
    discover.catalog = catalogId
    discover.query = search
    discover.genre = genre
    discover.movies = []
    discover.loading = true
    discover.error = null
    resetDiscoverDetail(discover)
    const seq = ++discover.listSeq
    markDiscoverDirty()

    try {
      const movies = discover.mediaType === 'anime'
        ? await invoke('animeList', { search, sort: catalogId === 'imdbRating' ? 'score' : 'popular' })
        : search
          ? await invoke('catalogSearch', discover.mediaType, search, discover.genre)
          : await invoke('catalogList', discover.mediaType, catalogId, discover.genre)
      if (seq !== discover.listSeq) return
      discover.movies = movies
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

  function openDiscoverTitle (id) {
    const discover = state.discover
    const item = discover.movies.find((movie) => movie.id === id)
    if (!item) return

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
    renderDiscoverDetail()
  }

  function renderGenreTabs () {
    if (!els.discoverGenres) return
    if (state.discover.mediaType === 'anime') {
      els.discoverGenres.innerHTML = ''
      return
    }
    const current = state.discover.genre
    els.discoverGenres.innerHTML = ['', ...GENRES]
      .map((genre) => `<button class="catalog-tab genre-tab${genre === current ? ' is-active' : ''}" type="button" data-action="discover-genre" data-genre="${esc(genre)}">${genre ? esc(genre) : 'All genres'}</button>`)
      .join('')
  }

  function renderDiscoverTabs () {
    const discover = state.discover
    for (const tab of els.discoverMedia.querySelectorAll('[data-media]')) {
      tab.classList.toggle('is-active', tab.dataset.media === discover.mediaType)
    }
    for (const tab of els.discoverTabs.querySelectorAll('[data-catalog]')) {
      tab.classList.toggle('is-active', !discover.query && tab.dataset.catalog === discover.catalog)
    }
  }

  function renderDiscoverStatus () {
    const discover = state.discover
    if (discover.selected) {
      els.discoverStatus.innerHTML = ''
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
      const noun = discover.mediaType === 'series' ? 'series' : 'movies'
      const label = discover.query ? `No ${noun} found for “${esc(discover.query)}”.` : `No ${noun} in this catalog right now.`
      els.discoverStatus.innerHTML = `<div class="catalog-note"><span>${label}</span></div>`
      return
    }
    els.discoverStatus.innerHTML = ''
  }

  function renderDiscoverGrid () {
    const discover = state.discover
    if (discover.selected || discover.loading || discover.error) {
      els.discoverGrid.innerHTML = ''
      return
    }
    els.discoverGrid.innerHTML = discover.movies.map(renderPosterCard).join('')
  }

  function renderPosterCard (movie) {
    return `
      <button class="poster-card" type="button" data-action="discover-open" data-id="${esc(movie.id)}">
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

  function renderTorrentSection () {
    const discover = state.discover
    return `
      <section class="torrent-options">
        <div class="section-head">
          <h2>Torrent options${discover.streamsLabel ? `<span class="section-label">${esc(discover.streamsLabel)}</span>` : ''}</h2>
          <span class="section-meta">${discover.streamsLoading ? 'Searching…' : discover.streams.length ? `${discover.streams.length} found` : ''}</span>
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
    return discover.streams.map(renderTorrentOption).join('')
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
      <article class="torrent-option">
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
      if (els.closeToTray) els.closeToTray.checked = Boolean(settings?.closeToTray)
      if (els.maxDownloads && Number.isInteger(settings?.maxActiveDownloads)) {
        els.maxDownloads.value = String(settings.maxActiveDownloads)
      }
    } catch {}
    if (els.subtitleLanguage) els.subtitleLanguage.value = localSetting(SUBTITLE_LANGUAGE_KEY) || ''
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

  function renderSettingsView () {
    const settings = state.settings
    settings.dirty = false
    const info = settings.info

    if (!info) {
      els.settingsBody.innerHTML = settings.loading
        ? '<div class="catalog-note"><span class="spinner" aria-hidden="true"></span><span>Reading cache…</span></div>'
        : settings.error
          ? `<div class="catalog-note is-error">${icon('alert')}<span>${esc(settings.error)}</span><button class="btn btn-secondary btn-sm" type="button" data-action="reload-cache-info">${icon('retry')}Retry</button></div>`
          : ''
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
          <div class="section-head"><h2>About</h2></div>
          <div class="settings-row">
            <div class="settings-row-text"><strong>Streami ${esc(version)}</strong><span class="settings-detail">${esc(platform)}</span></div>
          </div>
        </section>
      </div>`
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

  async function openDownloadsFolder () {
    try {
      await invoke('openDownloadsFolder')
    } catch (error) {
      showToast(error.message, 'error')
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
    const selected = new Set(torrent.download?.fileIndices || [])
    const saved = new Set(state.snapshot.library.filter((entry) => entry.infoHash === hash).map((entry) => entry.fileIndex))
    const indices = torrent.files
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

    openModal({
      title: 'Delete from Library?',
      message: `"${entry.title}" will be removed from Streami and deleted from this computer. This cannot be undone.`,
      confirmLabel: 'Delete file',
      cancelLabel: 'Keep it',
      danger: true,
      onConfirm: async () => {
        await invoke('deleteLibraryItem', id)
        if (state.localPlayback?.id === id) closeLocalPlayback({ release: true })
        await refreshState()
        if (state.view === 'watch') setView('library')
        showToast(`"${entry.title}" was deleted from your Library.`, 'info')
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
        // The 500 ms snapshot render replaces this button, so a plain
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
      case 'toggle-files': {
        const hash = target.dataset.hash
        if (!hash) return
        if (state.expanded.has(hash)) state.expanded.delete(hash)
        else state.expanded.add(hash)
        renderStreamList()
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
      case 'close-player':
        closeActiveStream()
        setView('discover')
        break
      case 'retry-stream':
        retryStream()
        break
      case 'play-local':
        if (target.dataset.id) playLocal(target.dataset.id)
        break
      case 'back-library':
        setView('library')
        break
      case 'ask-delete-library':
        if (target.dataset.id) askDeleteLibrary(target.dataset.id)
        break
      case 'ask-delete-current':
        if (state.localPlayback?.id) askDeleteLibrary(state.localPlayback.id)
        break
      case 'goto-torrent':
        if (target.dataset.hash) await gotoActiveTorrent(target.dataset.hash)
        break
      case 'modal-confirm':
        await submitModal()
        break
      case 'modal-cancel':
        if (!state.modal?.busy) closeModal()
        break
      case 'discover-media': {
        const mediaType = target.dataset.media
        if (!mediaType || mediaType === state.discover.mediaType) break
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
      case 'discover-open':
        if (target.dataset.id) openDiscoverTitle(target.dataset.id)
        break
      case 'discover-back':
        closeDiscoverTitle()
        break
      case 'discover-season':
        selectSeason(Number(target.dataset.season))
        break
      case 'discover-episode':
        if (target.dataset.id) selectEpisode(target.dataset.id)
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
      case 'set-theme':
        if (target.dataset.theme) applyTheme(target.dataset.theme)
        break
      case 'subtitle-tweak': {
        const kind = target.dataset.kind
        const delta = Number(target.dataset.delta) || 0
        if (kind === 'position') {
          const next = Math.min(40, Math.max(2, subtitlePosition() + delta))
          setLocalSetting(SUBTITLE_POSITION_KEY, String(next))
          refreshSubtitleControls()
        } else if (kind === 'sync') {
          const next = Math.round(Math.max(-10, Math.min(10, subtitleSync() + delta)) * 10) / 10
          setLocalSetting(SUBTITLE_SYNC_KEY, String(next))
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

  function activeMediaElement () {
    if (state.view === 'player' && state.activeStream) return els.streamVideo
    if (state.view === 'watch' && state.localPlayback) return els.localVideo
    return null
  }

  /**
   * Space: play/pause, Left/Right: seek, Up/Down: volume.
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
      default:
        return false
    }
  }

  function bindStaticEvents () {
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

    els.streamSubtitleSelect.addEventListener('change', () => changeSubtitle('stream', els.streamSubtitleSelect.value))
    els.localSubtitleSelect.addEventListener('change', () => changeSubtitle('local', els.localSubtitleSelect.value))
    els.streamAudioSelect.addEventListener('change', () => switchAudio(Number(els.streamAudioSelect.value)))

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

    els.subtitleLanguage.addEventListener('change', () => setLocalSetting(SUBTITLE_LANGUAGE_KEY, els.subtitleLanguage.value))
    els.rememberVolume.addEventListener('change', () => setLocalSetting(REMEMBER_VOLUME_KEY, els.rememberVolume.checked ? 'on' : 'off'))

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
      }
    })
    document.addEventListener('fullscreenchange', () => syncFullscreen(Boolean(document.fullscreenElement)))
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
      applyRememberedVolume(video)
    }

    streamVideo.addEventListener('waiting', () => {
      if (!state.activeStream || state.streamLoaderMode === 'error') return
      setStreamLoader('buffering', 'Buffering…', 'Waiting for the next pieces from peers.')
    })

    streamVideo.addEventListener('stalled', () => {
      if (!state.activeStream || state.streamLoaderMode === 'error') return
      setStreamLoader('buffering', 'Buffering…', 'The stream stalled. Waiting for peers to send more pieces.')
    })

    const hideStreamLoader = () => {
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    streamVideo.addEventListener('canplay', hideStreamLoader)
    streamVideo.addEventListener('playing', hideStreamLoader)
    streamVideo.addEventListener('seeking', mseOnSeeking)
    streamVideo.addEventListener('loadedmetadata', () => {
      if (state.activeStream && state.streamLoaderMode === 'buffering') setStreamLoader('hidden')
    })

    streamVideo.addEventListener('error', () => {
      if (!state.activeStream || !streamVideo.getAttribute('src')) return
      if (!streamVideo.error) return
      setStreamLoader('error', 'Playback failed', streamErrorText(streamVideo))
    })

    const localVideo = els.localVideo
    localVideo.addEventListener('seeking', mseOnSeeking)

    const hideLocalLoader = () => {
      if (state.localPlayback && state.localLoaderMode !== 'error') setLocalLoader('hidden')
    }
    localVideo.addEventListener('canplay', hideLocalLoader)
    localVideo.addEventListener('playing', hideLocalLoader)

    localVideo.addEventListener('waiting', () => {
      if (!state.localPlayback || state.localLoaderMode === 'error') return
      setLocalLoader('loading', 'Buffering…', 'Reading the next part of the file from your disk.')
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
    loadTheme()
    refreshSubtitleControls()
    bindStaticEvents()
    bindVideoEvents()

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

    api.onFullscreen((isFullscreen) => {
      syncFullscreen(Boolean(isFullscreen || document.fullscreenElement))
    })

    try {
      const snapshot = await invoke('getState')
      applySnapshot(snapshot)
      ensureDiscoverLoaded()
    } catch (error) {
      showToast(error.message || 'Streami could not load your Library.', 'error')
    } finally {
      hideBoot()
    }
  }

  init()
})()
