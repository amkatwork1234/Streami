(() => {
  'use strict'

  const FILE_PREVIEW_LIMIT = 40
  const api = window.streami

  const state = {
    snapshot: null,
    view: 'stream',
    activeStream: null,
    loadedStreamKey: null,
    streamSwitch: null,
    streamLoaderMode: 'hidden',
    localPlayback: null,
    loadedLocalId: null,
    localLoaderMode: 'hidden',
    expanded: new Set(),
    modal: null,
    addBusy: false,
    openBusy: false
  }

  const byId = (id) => document.getElementById(id)
  const els = {
    main: byId('main'),
    viewStream: byId('view-stream'),
    viewLibrary: byId('view-library'),
    viewWatch: byId('view-watch'),
    navStream: byId('nav-stream'),
    navLibrary: byId('nav-library'),
    navStreamCount: byId('nav-stream-count'),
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
    streamSaveSlot: byId('stream-save-slot'),
    emptyState: byId('empty-state'),
    torrentList: byId('torrent-list'),
    libraryBody: byId('library-body'),
    localVideo: byId('local-video'),
    localLoader: byId('local-loader'),
    localSpinner: byId('local-spinner'),
    localLoaderTitle: byId('local-loader-title'),
    localLoaderSub: byId('local-loader-sub'),
    watchTitle: byId('watch-title'),
    watchMeta: byId('watch-meta'),
    toastStack: byId('toast-stack'),
    modalRoot: byId('modal-root'),
    boot: byId('boot')
  }

  // ------------------------------------------------------------- primitives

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

    els.navStreamCount.textContent = torrentCount > 99 ? '99+' : String(torrentCount)
    els.navStreamCount.classList.toggle('hidden', torrentCount === 0)
    els.navLibraryCount.textContent = libraryCount > 99 ? '99+' : String(libraryCount)
    els.navLibraryCount.classList.toggle('hidden', libraryCount === 0)

    const streamActive = state.view === 'stream'
    const libraryActive = state.view === 'library' || state.view === 'watch'
    els.navStream.classList.toggle('is-active', streamActive)
    els.navStream.toggleAttribute('aria-current', streamActive)
    if (streamActive) els.navStream.setAttribute('aria-current', 'page')
    els.navLibrary.classList.toggle('is-active', libraryActive)
    els.navLibrary.toggleAttribute('aria-current', libraryActive)
    if (libraryActive) els.navLibrary.setAttribute('aria-current', 'page')

    els.downloadsPath.textContent = snapshot.app.downloadsDir
    els.downloadsPath.title = snapshot.app.downloadsDir
  }

  function renderCurrentView () {
    if (!state.snapshot) return
    if (state.view === 'stream') renderStreamView()
    else if (state.view === 'library') renderLibrary()
    else if (state.view === 'watch') renderWatchView()
  }

  function setView (next) {
    if (state.view === next) {
      renderCurrentView()
      return
    }

    const previous = state.view
    state.view = next

    if (previous === 'stream' && next !== 'stream') {
      pauseVideo(els.streamVideo)
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    if (previous === 'watch' && next !== 'watch') {
      closeLocalPlayback({ release: true })
    }

    els.viewStream.classList.toggle('hidden', next !== 'stream')
    els.viewLibrary.classList.toggle('hidden', next !== 'library')
    els.viewWatch.classList.toggle('hidden', next !== 'watch')
    els.main.scrollTop = 0

    renderNav()
    renderCurrentView()

    if (next === 'stream' && state.activeStream) {
      els.playbackZone.scrollIntoView({ behavior: 'instant', block: 'start' })
    }
  }

  function applySnapshot (snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return
    state.snapshot = snapshot
    reconcileStream(snapshot)
    reconcileLocal(snapshot)
    renderNav()
    renderCurrentView()

    if (state.activeStream && state.view === 'stream') {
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

    pauseVideo(video)
    video.removeAttribute('src')
    video.load()

    if (stream.local) {
      setStreamLoader('loading', 'Opening saved video…', 'Loading from your Library.')
    } else if (stream.transcode) {
      setStreamLoader('loading', 'Preparing audio…', `Converting ${String(stream.audioCodec || 'unsupported').toUpperCase()} audio to AAC for the built-in player.`)
    } else {
      setStreamLoader('loading', 'Connecting to peers…', 'Playback starts as soon as the first pieces arrive.')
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

  function renderPlaybackZone () {
    const stream = state.activeStream
    if (!stream) {
      els.playbackZone.classList.add('hidden')
      return
    }

    els.playbackZone.classList.remove('hidden')
    const key = `${stream.infoHash}:${stream.fileIndex}:${stream.url}`
    if (state.loadedStreamKey !== key) {
      state.loadedStreamKey = key
      loadStreamSource(stream)
      if (state.view === 'stream') {
        els.playbackZone.scrollIntoView({ behavior: 'instant', block: 'start' })
      }
    }
    renderPlaybackInfo()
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
    else if (stream.transcode) subParts.push(`${String(stream.audioCodec || 'Audio').toUpperCase()} → AAC`)
    else subParts.push('Streaming from torrent')
    els.streamSub.textContent = subParts.join(' · ')

    if (stream.local) {
      els.streamSaveSlot.innerHTML = `<span class="saved-state is-done">${icon('check')}In your Library</span>`
      return
    }

    const download = torrent?.download
    if (download && download.fileIndices.includes(stream.fileIndex)) {
      const file = torrent.files.find((item) => item.index === stream.fileIndex)
      const progress = Math.round(clamp01(file ? file.progress : 0) * 100)
      const done = Boolean(file?.done)
      if (download.status === 'error') {
        els.streamSaveSlot.innerHTML = `<span class="saved-state">${icon('alert')}Download failed</span>`
      } else if (download.status === 'paused') {
        els.streamSaveSlot.innerHTML = `<span class="saved-state">${icon('pause')}Download paused</span>`
      } else if (done) {
        els.streamSaveSlot.innerHTML = `<span class="saved-state is-done">${icon('check')}Saved to Library</span>`
      } else {
        els.streamSaveSlot.innerHTML = `<span class="saved-state">${icon('download')}Saving… ${progress}%</span>`
      }
      return
    }

    els.streamSaveSlot.innerHTML = `<button class="btn btn-secondary btn-sm" type="button" data-action="download-current">${icon('download')}Save for later</button>`
  }

  async function startStream (infoHash, fileIndex) {
    const stream = await invoke('streamFile', infoHash, fileIndex)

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

    if (state.view !== 'stream') setView('stream')
    else renderCurrentView()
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
    pauseVideo(els.streamVideo)
    els.streamVideo.removeAttribute('src')
    els.streamVideo.load()
    state.activeStream = null
    state.loadedStreamKey = null
    state.streamSwitch = null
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
      showToast(`"${entry.title}" finished downloading. Now playing from your Library.`, 'success')
      return
    }

    closeActiveStream({ silent: true, skipRender: true })
  }

  // ------------------------------------------------------------- stream view

  function renderStreamView () {
    const torrents = state.snapshot.torrents
    els.emptyState.classList.toggle('hidden', torrents.length > 0)
    renderPlaybackZone()
    renderStreamList()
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
      els.torrentList.innerHTML = ''
      return
    }
    els.torrentList.innerHTML = torrents.map(renderTorrentCard).join('')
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
    const subText = torrent.download
      ? 'Checking saved data and looking for peers. Your download continues when the torrent is ready.'
      : 'Finding peers and fetching file details. Large torrents can take a few seconds.'
    return `
      <article class="torrent-card" data-torrent="${esc(torrent.infoHash)}">
        <div class="torrent-head">
          <div class="torrent-badge" style="--hue: ${hueOf(torrent.infoHash)}">${icon('film')}</div>
          <div class="torrent-title">
            <div class="torrent-name-row">
              <h2 class="torrent-name">${esc(title)}</h2>
              <span class="status-pill"><span class="pill-dot"></span>Loading</span>
            </div>
            <div class="torrent-meta"><span>${esc(torrent.infoHash.slice(0, 12))}…</span></div>
          </div>
          <div class="torrent-head-actions">${removeTorrentButton(torrent)}</div>
        </div>
        <div class="torrent-loading">
          <span class="spinner" aria-hidden="true"></span>
          <div><strong>Looking for peers…</strong><p>${esc(subText)}</p></div>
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

  function fileDisplayRank (torrent, file) {
    if (isFilePlaying(torrent, file)) return 0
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

    const sortedFiles = [...torrent.files].sort((a, b) => {
      return fileDisplayRank(torrent, a) - fileDisplayRank(torrent, b) || a.index - b.index
    })
    const visibleFiles = expanded ? sortedFiles : sortedFiles.slice(0, FILE_PREVIEW_LIMIT)

    const videoCount = torrent.files.filter((file) => file.isVideo).length
    const metaParts = [plural(torrent.files.length, 'file'), formatBytes(torrent.totalLength)]
    if (videoCount > 0) metaParts.push(plural(videoCount, 'video'))
    metaParts.push(plural(torrent.peers, 'peer'))

    let statusPill = '<span class="status-pill is-ready"><span class="pill-dot"></span>Ready</span>'
    if (download) {
      if (failed) statusPill = '<span class="status-pill is-error"><span class="pill-dot"></span>Failed</span>'
      else if (paused) statusPill = '<span class="status-pill is-paused"><span class="pill-dot"></span>Paused</span>'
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

    const downloadAllButton = canDownloadAll
      ? `<button class="btn btn-secondary btn-sm" type="button" data-action="download-all" data-hash="${esc(torrent.infoHash)}">${icon('download')}Download all</button>`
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
            <div class="torrent-meta">${metaParts.map((part) => `<span>${esc(part)}</span>`).join('')}</div>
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

    const meta = [`<span>${esc(formatBytes(file.length))}</span>`]
    if (ext) meta.push(`<span>${esc(ext)}</span>`)
    if (selected && !file.done) meta.push(`<span>${progress}% downloaded</span>`)

    let actions = ''

    if (playing) {
      actions += `<span class="row-playing">${icon('play')}Playing</span>`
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

  function renderDownloadPanel (torrent) {
    const download = torrent.download
    const percent = Math.round(clamp01(download.progress) * 100)
    const status = download.status

    const panelClass = status === 'paused' ? ' is-paused' : status === 'error' ? ' is-error' : ''
    const eyebrow = status === 'paused' ? 'On hold' : status === 'error' ? 'Needs attention' : 'Saving to your Library'
    const headline = status === 'paused'
      ? 'Download paused'
      : status === 'error'
        ? 'Download failed'
        : percent >= 100
          ? 'Finishing up…'
          : 'Download in progress'

    const stats = [`<span class="dl-percent">${percent}%</span>`]
    if (status === 'downloading') {
      stats.push(`<span>${esc(formatSpeed(download.speed))}</span>`)
      if (download.etaMs != null) stats.push(`<span>${esc(formatEta(download.etaMs))} left</span>`)
    } else if (status === 'paused') {
      stats.push('<span>Paused</span>')
    } else if (status === 'error') {
      stats.push('<span>Stopped</span>')
    }

    let note
    if (status === 'paused') note = 'Saved data is kept. Resume when you are ready.'
    else if (status === 'error') note = 'The torrent stopped. Remove it and add the torrent again to retry.'
    else note = 'Keep Streami open until this finishes. You can keep streaming meanwhile.'

    const sizeText = download.totalLength > 0
      ? `${plural(download.fileCount, 'file')} · ${formatBytes(download.downloadedBytes)} of ${formatBytes(download.totalLength)}`
      : plural(download.fileCount, 'file')

    const buttons = []
    if (status === 'paused') {
      buttons.push(`<button class="btn btn-primary btn-sm" type="button" data-action="resume-download" data-hash="${esc(torrent.infoHash)}">${icon('play')}Resume</button>`)
    } else if (status === 'downloading') {
      buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="pause-download" data-hash="${esc(torrent.infoHash)}">${icon('pause')}Pause</button>`)
    }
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
      const totalSize = library.reduce((sum, entry) => sum + (entry.size || 0), 0)
      html += `
        <section class="library-section">
          <div class="section-head">
            <h2>Saved files</h2>
            <span class="section-meta">${esc(plural(library.length, 'file'))} · ${esc(formatBytes(totalSize))}</span>
          </div>
          <div class="library-grid">${library.map(renderLibraryCard).join('')}</div>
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
          <button class="btn btn-primary" type="button" data-action="nav-stream">${icon('play')}Find something to stream</button>
        </div>`
    }

    els.libraryBody.innerHTML = html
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
      : status === 'paused'
        ? 'Paused'
        : status === 'error'
          ? 'Failed'
          : percent >= 100
            ? 'Finishing'
            : 'Downloading'

    const pillClass = status === 'paused'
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
      if (download.peers > 0) bits.push(plural(download.peers, 'peer'))
      statsText = bits.join(' · ')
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
    }
    buttons.push(`<button class="btn btn-secondary btn-sm" type="button" data-action="goto-torrent" data-hash="${esc(torrent.infoHash)}">View</button>`)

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
            <span class="dl-card-stats" title="${esc(statsText)}">${esc(statsText)}</span>
            <div class="dl-card-actions">${buttons.join('')}</div>
          </div>
        </div>
      </article>`
  }

  function renderLibraryCard (entry) {
    const playable = Boolean(entry.canPlay && entry.url)
    const coverIcon = entry.mediaType === 'video' ? 'film' : 'file'
    const coverContent = `${icon(coverIcon, 'cover-icon')}<span class="format-badge">${esc(extOf(entry.fileName) || 'FILE')}</span>${playable ? `<span class="cover-play">${icon('play')}Play</span>` : ''}`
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
      els.localVideo.removeAttribute('src')
      els.localVideo.load()
      state.loadedLocalId = null
      state.localPlayback = null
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
    pauseVideo(video)
    video.removeAttribute('src')
    video.load()
    setLocalLoader('loading', 'Opening video…', 'Loading from your disk.')
    video.src = entry.url
    video.load()
    const playPromise = video.play()
    if (playPromise?.catch) playPromise.catch(() => {})
  }

  function updateWatchMeta (entry) {
    const parts = []
    const ext = extOf(entry.fileName)
    if (ext) parts.push(ext)
    parts.push(formatBytes(entry.size))
    const added = formatDate(entry.addedAt)
    if (added) parts.push(added)
    const duration = formatDuration(els.localVideo.duration)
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

    if (state.loadedLocalId !== entry.id || els.localVideo.getAttribute('src') !== entry.url) {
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
    if (state.view !== 'stream') setView('stream')
    requestAnimationFrame(() => {
      const card = els.torrentList.querySelector(`[data-torrent="${CSS.escape(hash)}"]`)
      card?.scrollIntoView({ block: 'start', behavior: 'smooth' })
    })
  }

  async function handleAction (action, target) {
    switch (action) {
      case 'nav-stream':
        setView('stream')
        break
      case 'nav-library':
        setView('library')
        break
      case 'open-torrent':
        await openTorrentFile()
        break
      case 'open-folder':
        await openDownloadsFolder()
        break
      case 'stream-file': {
        const hash = target.dataset.hash
        const index = Number(target.dataset.index)
        if (!hash || !Number.isInteger(index)) return
        target.disabled = true
        try {
          await startStream(hash, index)
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      }
      case 'download-file': {
        const hash = target.dataset.hash
        const index = Number(target.dataset.index)
        if (!hash || !Number.isInteger(index)) return
        target.disabled = true
        try {
          await startDownload(hash, [index])
        } finally {
          if (target.isConnected) target.disabled = false
        }
        break
      }
      case 'download-all':
        if (target.dataset.hash) {
          target.disabled = true
          try {
            await startDownloadAll(target.dataset.hash)
          } finally {
            if (target.isConnected) target.disabled = false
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
      case 'close-player':
        closeActiveStream()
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
      default:
        break
    }
  }

  function isTypingTarget (target) {
    if (!target) return false
    const tag = target.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable
  }

  function bindStaticEvents () {
    els.addForm.addEventListener('submit', (event) => {
      event.preventDefault()
      addFromInput()
    })

    els.magnetInput.addEventListener('input', () => {
      if (!els.magnetError.classList.contains('hidden')) clearFieldError()
    })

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
        }
        return
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
        if (state.modal) return
        event.preventDefault()
        openTorrentFile()
        return
      }

      if (event.key === '/' && !state.modal && state.view === 'stream' && !isTypingTarget(event.target)) {
        event.preventDefault()
        els.magnetInput.focus()
        els.magnetInput.select()
      }
    })
  }

  function bindVideoEvents () {
    const streamVideo = els.streamVideo

    streamVideo.addEventListener('waiting', () => {
      if (!state.activeStream || state.streamLoaderMode === 'error') return
      setStreamLoader('buffering', 'Buffering…', 'Waiting for the next pieces from peers.')
    })

    const hideStreamLoader = () => {
      if (state.activeStream && state.streamLoaderMode !== 'error') setStreamLoader('hidden')
    }
    streamVideo.addEventListener('canplay', hideStreamLoader)
    streamVideo.addEventListener('playing', hideStreamLoader)
    streamVideo.addEventListener('loadedmetadata', () => {
      if (state.activeStream && state.streamLoaderMode === 'buffering') setStreamLoader('hidden')
    })

    streamVideo.addEventListener('error', () => {
      if (!state.activeStream || !streamVideo.getAttribute('src')) return
      if (!streamVideo.error) return
      setStreamLoader('error', 'Playback failed', streamErrorText(streamVideo))
    })

    const localVideo = els.localVideo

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

    try {
      const snapshot = await invoke('getState')
      applySnapshot(snapshot)
    } catch (error) {
      showToast(error.message || 'Streami could not load your Library.', 'error')
    } finally {
      hideBoot()
    }
  }

  init()
})()
