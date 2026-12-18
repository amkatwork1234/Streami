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
  addMagnet: (magnet) => ipcRenderer.invoke('torrent:add-magnet', magnet),
  openTorrentFile: () => ipcRenderer.invoke('torrent:open-file'),
  streamFile: (infoHash, fileIndex) => ipcRenderer.invoke('torrent:stream', infoHash, fileIndex),
  downloadFiles: (infoHash, fileIndices) => ipcRenderer.invoke('torrent:download', infoHash, fileIndices),
  pauseDownload: (infoHash) => ipcRenderer.invoke('torrent:pause', infoHash),
  resumeDownload: (infoHash) => ipcRenderer.invoke('torrent:resume', infoHash),
  removeTorrent: (infoHash) => ipcRenderer.invoke('torrent:remove', infoHash),
  deleteLibraryItem: (id) => ipcRenderer.invoke('library:delete', id),
  onState: (callback) => subscribe('state:update', callback),
  onNotice: (callback) => subscribe('notice', callback)
})
