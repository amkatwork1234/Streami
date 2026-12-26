const { contextBridge, ipcRenderer } = require('electron')

function subscribe (channel, callback) {
  const listener = (_event, payload) => callback(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

contextBridge.exposeInMainWorld('streami', {
  platform: process.platform,
  getState: () => ipcRenderer.invoke('app:get-state'),
  openDownloadsFolder: () => ipcRenderer.invoke('app:open-downloads'),
  openDataFolder: () => ipcRenderer.invoke('app:open-data'),
  cacheInfo: () => ipcRenderer.invoke('cache:info'),
  clearCache: (target, options) => ipcRenderer.invoke('cache:clear', target, options),
  toggleSavedTitle: (item, list) => ipcRenderer.invoke('saved:toggle', item, list),
  addMagnet: (magnet, options) => ipcRenderer.invoke('torrent:add-magnet', magnet, options),
  openTorrentFile: () => ipcRenderer.invoke('torrent:open-file'),
  addTorrentFileBuffer: (buffer) => ipcRenderer.invoke('torrent:add-file-buffer', buffer),
  torrentFiles: (infoHash) => ipcRenderer.invoke('torrent:files', infoHash),
  streamFile: (infoHash, fileIndex, options) => ipcRenderer.invoke('torrent:stream', infoHash, fileIndex, options),
  downloadFiles: (infoHash, fileIndices) => ipcRenderer.invoke('torrent:download', infoHash, fileIndices),
  pauseDownload: (infoHash) => ipcRenderer.invoke('torrent:pause', infoHash),
  resumeDownload: (infoHash) => ipcRenderer.invoke('torrent:resume', infoHash),
  moveDownloadInQueue: (infoHash, direction) => ipcRenderer.invoke('torrent:queue-move', infoHash, direction),
  retryDownload: (infoHash) => ipcRenderer.invoke('torrent:retry', infoHash),
  retryPeers: (infoHash) => ipcRenderer.invoke('torrent:retry-peers', infoHash),
  removeTorrent: (infoHash) => ipcRenderer.invoke('torrent:remove', infoHash),
  deleteLibraryItem: (id) => ipcRenderer.invoke('library:delete', id),
  showLibraryItemInFolder: (id) => ipcRenderer.invoke('library:show-in-folder', id),
  listSubtitles: (target) => ipcRenderer.invoke('subtitle:list', target),
  searchOnlineSubtitles: (target, options) => ipcRenderer.invoke('subtitle:search-online', target, options),
  loadSubtitle: (target, subtitleId) => ipcRenderer.invoke('subtitle:load', target, subtitleId),
  downloadWithSubtitle: (target, payload) => ipcRenderer.invoke('subtitle:download-with-video', target, payload),
  openSubtitleFile: () => ipcRenderer.invoke('subtitle:open-file'),
  saveSubtitleFile: (payload) => ipcRenderer.invoke('subtitle:save-file', payload),
  setFullscreen: (value) => ipcRenderer.invoke('window:set-fullscreen', value),
  getAppSettings: () => ipcRenderer.invoke('settings:get'),
  setAppSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  addLocalVideo: () => ipcRenderer.invoke('library:add-local-video'),
  getLibraryMediaInfo: (id, options) => ipcRenderer.invoke('library:media-info', id, options),
  setPlaybackProgress: (target, position, duration) => ipcRenderer.invoke('playback:set-progress', target, position, duration),
  onFullscreen: (callback) => subscribe('window:fullscreen', callback),
  catalogList: (mediaType, catalogId, genre) => ipcRenderer.invoke('catalog:list', mediaType, catalogId, genre),
  catalogListPage: (mediaType, catalogId, genre, options) => ipcRenderer.invoke('catalog:list-page', mediaType, catalogId, genre, options),
  catalogSearch: (mediaType, query, genre) => ipcRenderer.invoke('catalog:search', mediaType, query, genre),
  catalogMeta: (mediaType, imdbId) => ipcRenderer.invoke('catalog:meta', mediaType, imdbId),
  catalogStreams: (videoId) => ipcRenderer.invoke('catalog:streams', videoId),
  animeList: (options) => ipcRenderer.invoke('anime:list', options),
  animeListPage: (options) => ipcRenderer.invoke('anime:list-page', options),
  animeMeta: (id) => ipcRenderer.invoke('anime:meta', id),
  onState: (callback) => subscribe('state:update', callback),
  onNotice: (callback) => subscribe('notice', callback),
  onOpenMagnet: (callback) => subscribe('app:open-magnet', callback)
})
