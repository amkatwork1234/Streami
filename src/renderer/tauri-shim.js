(() => {
  'use strict'

  const tauri = window.__TAURI__
  if (!tauri || window.streami) return

  const core = tauri.core || tauri
  const internals = window.__TAURI_INTERNALS__
  const invokeRaw = core?.invoke
    ? core.invoke.bind(core)
    : internals?.invoke
      ? internals.invoke.bind(internals)
      : null
  if (!invokeRaw) return

  const userAgent = navigator.userAgent || ''
  const platform = /Android/i.test(userAgent) ? 'android' : /Windows/i.test(userAgent) ? 'win32' : /Mac/i.test(userAgent) ? 'darwin' : 'linux'

  function normalizeError (error) {
    if (typeof error === 'string') return error
    if (error && typeof error.message === 'string') return error.message
    return 'Something went wrong.'
  }

  async function call (command, args) {
    try {
      const data = await invokeRaw(command, args)
      return { ok: true, data }
    } catch (error) {
      return { ok: false, error: normalizeError(error) }
    }
  }

  function toBase64 (buffer) {
    let bytes
    if (buffer instanceof ArrayBuffer) {
      bytes = new Uint8Array(buffer)
    } else if (ArrayBuffer.isView(buffer)) {
      bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    } else {
      bytes = new Uint8Array(buffer || [])
    }
    let binary = ''
    const chunk = 0x8000
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk))
    }
    return btoa(binary)
  }

  function subscribe (event, callback) {
    const listen = tauri.event?.listen
    if (!listen) return () => {}
    let unlisten = null
    let disposed = false
    Promise.resolve(listen(event, (payload) => callback(payload?.payload)))
      .then((fn) => {
        if (disposed) {
          try { fn() } catch {}
        } else {
          unlisten = fn
        }
      })
      .catch(() => {})
    return () => {
      disposed = true
      if (unlisten) {
        try { unlisten() } catch {}
      }
    }
  }

  const androidPlayerListeners = new Set()
  window.__streamiAndroidPlayerEvent = (payload) => {
    for (const listener of androidPlayerListeners) {
      try {
        listener(payload)
      } catch {}
    }
  }

  const androidMagnetListeners = new Set()
  window.__streamiAndroidMagnetEvent = (payload) => {
    const url = typeof payload === 'string' ? payload : payload?.url
    if (!url) return
    for (const listener of androidMagnetListeners) {
      try {
        listener(url)
      } catch {}
    }
  }

  async function consumeAndroidMagnets () {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await call('plugin:streami-player|consume_magnets')
      if (result?.ok) {
        return Array.isArray(result.data?.magnets) ? result.data.magnets : []
      }
      if (!/not managed/i.test(result?.error || '')) return []
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return []
  }

  const androidPlayer = {
    available: platform === 'android',
    load: (options) => call('plugin:streami-player|load', { options: options || {} }),
    play: () => call('plugin:streami-player|play'),
    pause: () => call('plugin:streami-player|pause'),
    seek: (position) => call('plugin:streami-player|seek', { position }),
    setSpeed: (speed) => call('plugin:streami-player|set_speed', { speed }),
    stop: () => call('plugin:streami-player|stop'),
    setRect: (x, y, width, height, dpr) => call('plugin:streami-player|set_rect', {
      x,
      y,
      width,
      height,
      dpr
    }),
    setFullscreen: (fullscreen) => call('plugin:streami-player|set_fullscreen', {
      fullscreen: Boolean(fullscreen)
    }),
    selectAudio: (index) => call('plugin:streami-player|select_audio', { index }),
    selectSubtitle: (index) => call('plugin:streami-player|select_subtitle', { index }),
    setSubtitleText: (text) => call('plugin:streami-player|set_subtitle_text', { text: String(text || '') }),
    setSubtitleStyle: (scale, background, position) => call('plugin:streami-player|set_subtitle_style', {
      scale,
      background,
      position
    }),
    onEvent: (callback) => {
      if (typeof callback !== 'function') return () => {}
      androidPlayerListeners.add(callback)
      return () => androidPlayerListeners.delete(callback)
    }
  }

  window.streami = {
    platform,
    androidPlayer,
    getState: () => call('get_state'),
    openDownloadsFolder: () => call('open_downloads_folder'),
    openDataFolder: () => call('open_data_folder'),
    openTorrentFolder: (infoHash) => call('open_torrent_folder', { infoHash }),
    cacheInfo: () => call('get_cache_info'),
    clearCache: (target, options) => call('clear_cache', { target, options: options || null }),
    toggleSavedTitle: (item, list) => call('toggle_saved_title', { item, list }),
    addMagnet: (magnet, options) => call('add_magnet', { magnet, options: options || null }),
    openTorrentFile: () => call('open_torrent_file'),
    addTorrentFileBuffer: (buffer) => call('add_torrent_file_buffer', { data: toBase64(buffer) }),
    torrentFiles: (infoHash) => call('torrent_files', { infoHash }),
    streamFile: (infoHash, fileIndex, options) => call('stream_file', { infoHash, fileIndex, options: options || null }),
    downloadFiles: (infoHash, fileIndices) => call('download_files', { infoHash, fileIndices }),
    pauseDownload: (infoHash) => call('pause_download', { infoHash }),
    resumeDownload: (infoHash) => call('resume_download', { infoHash }),
    pauseAllDownloads: () => call('pause_all_downloads'),
    resumeAllDownloads: () => call('resume_all_downloads'),
    moveDownloadInQueue: (infoHash, direction) => call('move_download_in_queue', { infoHash, direction }),
    retryDownload: (infoHash) => call('retry_download', { infoHash }),
    retryPeers: (infoHash) => call('retry_peers', { infoHash }),
    removeTorrent: (infoHash) => call('remove_torrent', { infoHash }),
    deleteLibraryItem: (id) => call('delete_library_item', { id }),
    showLibraryItemInFolder: (id) => call('show_library_item_in_folder', { id }),
    matchLibraryMetadata: (id) => call('match_library_metadata', { id }),
    matchUnmatchedLibraryMetadata: () => call('match_unmatched_library_metadata'),
    libraryMetadataCandidates: (id) => call('library_metadata_candidates', { id }),
    applyLibraryMetadata: (id, candidate) => call('apply_library_metadata', { id, candidate }),
    clearLibraryMetadata: (id) => call('clear_library_metadata', { id }),
    listSubtitles: (target) => call('list_subtitles', { target }),
    searchOnlineSubtitles: (target, options) => call('search_online_subtitles', {
      target,
      options: options || null
    }),
    loadSubtitle: (target, subtitleId) => call('load_subtitle', { target, subtitleId }),
    downloadWithSubtitle: (target, payload) => call('download_with_subtitle', {
      target,
      payload: payload || {}
    }),
    openSubtitleFile: () => call('open_subtitle_file'),
    saveSubtitleFile: (payload) => call('save_subtitle_file', { payload: payload || {} }),
    setFullscreen: (value) => call('set_fullscreen', { value: Boolean(value) }),
    getAppSettings: () => call('get_app_settings'),
    setAppSettings: (patch) => call('set_app_settings', { patch }),
    checkForUpdate: () => call('check_for_update'),
    installUpdate: () => call('install_update'),
    onUpdateProgress: (callback) => subscribe('update:progress', callback),
    listAddons: () => call('list_addons'),
    readAddon: (id) => call('read_addon', { id }),
    installAddon: () => call('install_addon'),
    removeAddon: (id) => call('remove_addon', { id }),
    setAddonEnabled: (id, enabled) => call('set_addon_enabled', { id, enabled: Boolean(enabled) }),
    addonFetch: (addonId, url, method, headers, body) => call('addon_fetch', {
      addonId,
      url,
      method: method || 'GET',
      headers: headers || null,
      body: body == null ? null : String(body)
    }),
    windowMinimize: () => call('window_minimize'),
    windowToggleMaximize: () => call('window_toggle_maximize'),
    windowClose: () => call('window_close'),
    windowStartResize: (direction) => {
      const getCurrentWindow = tauri.window?.getCurrentWindow
      if (typeof getCurrentWindow !== 'function') {
        return Promise.resolve({ ok: false, error: 'Window resizing is not available.' })
      }
      try {
        const win = getCurrentWindow()
        if (typeof win?.startResizeDragging !== 'function') {
          return Promise.resolve({ ok: false, error: 'Window resizing is not available.' })
        }
        return win.startResizeDragging(direction)
          .then(() => ({ ok: true, data: null }))
          .catch((error) => ({ ok: false, error: normalizeError(error) }))
      } catch (error) {
        return Promise.resolve({ ok: false, error: normalizeError(error) })
      }
    },
    addLocalVideo: () => call('add_local_video'),
    addLocalFolder: () => call('add_local_folder'),
    getLibraryMediaInfo: (id, options) => call('get_library_media_info', { id, options: options || null }),
    setPlaybackProgress: (target, position, duration, immediate) => call('set_playback_progress', {
      target,
      position,
      duration: duration == null ? null : duration,
      immediate: Boolean(immediate)
    }),
    onFullscreen: (callback) => subscribe('window:fullscreen', callback),
    catalogList: (mediaType, catalogId, genre) => call('catalog_list', { mediaType, catalogId, genre }),
    catalogListPage: (mediaType, catalogId, genre, options) => call('catalog_list_page', {
      mediaType,
      catalogId,
      genre,
      options: options || null
    }),
    catalogSearch: (mediaType, query, genre) => call('catalog_search', { mediaType, query, genre }),
    catalogMeta: (mediaType, imdbId) => call('catalog_meta', { mediaType, imdbId }),
    catalogStreams: (videoId) => call('catalog_streams', { videoId }),
    animeList: (options) => call('anime_list', { options: options || {} }),
    animeListPage: (options) => call('anime_list_page', { options: options || {} }),
    animeMeta: (id) => call('anime_meta', { id }),
    onState: (callback) => subscribe('state:update', callback),
    onNotice: (callback) => subscribe('notice', callback),
    onOpenMagnet: (callback) => {
      const unsubscribe = subscribe('app:open-magnet', callback)
      if (platform !== 'android' || typeof callback !== 'function') return unsubscribe
      androidMagnetListeners.add(callback)
      consumeAndroidMagnets().then((magnets) => {
        for (const url of magnets) {
          try { callback(url) } catch {}
        }
      }).catch(() => {})
      return () => {
        unsubscribe()
        androidMagnetListeners.delete(callback)
      }
    }
  }
})()
