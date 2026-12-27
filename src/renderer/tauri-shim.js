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
  const platform = /Windows/i.test(userAgent) ? 'win32' : /Mac/i.test(userAgent) ? 'darwin' : 'linux'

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

  function unavailable () {
    return Promise.resolve({ ok: false, error: 'Not available in this build yet.' })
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

  window.streami = {
    platform,
    getState: () => call('get_state'),
    openDownloadsFolder: () => call('open_downloads_folder'),
    openDataFolder: () => call('open_data_folder'),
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
    moveDownloadInQueue: (infoHash, direction) => call('move_download_in_queue', { infoHash, direction }),
    retryDownload: (infoHash) => call('retry_download', { infoHash }),
    retryPeers: (infoHash) => call('retry_peers', { infoHash }),
    removeTorrent: (infoHash) => call('remove_torrent', { infoHash }),
    deleteLibraryItem: (id) => call('delete_library_item', { id }),
    showLibraryItemInFolder: (id) => call('show_library_item_in_folder', { id }),
    listSubtitles: unavailable,
    searchOnlineSubtitles: unavailable,
    loadSubtitle: unavailable,
    downloadWithSubtitle: unavailable,
    openSubtitleFile: unavailable,
    saveSubtitleFile: unavailable,
    setFullscreen: (value) => call('set_fullscreen', { value: Boolean(value) }),
    getAppSettings: () => call('get_app_settings'),
    setAppSettings: (patch) => call('set_app_settings', { patch }),
    windowMinimize: () => call('window_minimize'),
    windowToggleMaximize: () => call('window_toggle_maximize'),
    windowClose: () => call('window_close'),
    addLocalVideo: () => call('add_local_video'),
    getLibraryMediaInfo: (id, options) => call('get_library_media_info', { id, options: options || null }),
    setPlaybackProgress: (target, position, duration) => call('set_playback_progress', {
      target,
      position,
      duration: duration == null ? null : duration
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
    onOpenMagnet: (callback) => subscribe('app:open-magnet', callback)
  }
})()
