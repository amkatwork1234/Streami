import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, screen, session, shell, Tray } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { TorrentService } from './torrent-service.js'
import { createCatalogService } from './catalog.js'
import { createAnimeService } from './anime.js'
import { collectMagnetUrls, extractMagnetUrl } from './magnet-links.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..', '..')
const isDev = process.argv.includes('--dev')
const isMac = process.platform === 'darwin'

let mainWindow = null
let service = null
let quitting = false
let downloadDir = null
let dataDir = null
let tray = null
let settingsFile = null
let rendererReady = false
const pendingMagnets = []
const appSettings = { closeToTray: false, maxActiveDownloads: 2, windowBounds: null }

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

function resolveDirectories () {
  if (process.env.STREAMI_DATA_DIR) {
    return {
      dataDir: path.resolve(process.env.STREAMI_DATA_DIR),
      downloadDir: path.resolve(process.env.STREAMI_DOWNLOAD_DIR || path.join(process.env.STREAMI_DATA_DIR, 'downloads'))
    }
  }

  let videosDir
  try {
    videosDir = app.getPath('videos')
  } catch {
    videosDir = app.getPath('downloads')
  }

  return {
    dataDir: app.getPath('userData'),
    downloadDir: process.env.STREAMI_DOWNLOAD_DIR
      ? path.resolve(process.env.STREAMI_DOWNLOAD_DIR)
      : path.join(videosDir, 'Streami')
  }
}

function sendToWindow (channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const contents = mainWindow.webContents
  if (contents.isDestroyed()) return
  contents.send(channel, payload)
}

function flushPendingMagnets () {
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) return
  const contents = mainWindow.webContents
  if (contents.isDestroyed()) return
  while (pendingMagnets.length > 0) {
    contents.send('app:open-magnet', pendingMagnets.shift())
  }
}

function queueMagnet (url) {
  const magnet = extractMagnetUrl(url)
  if (!magnet) return
  if (!pendingMagnets.includes(magnet)) pendingMagnets.push(magnet)
  showMainWindow()
  flushPendingMagnets()
}

function registerMagnetProtocol () {
  try {
    if (process.defaultApp) {
      let entry = ''
      for (let index = 1; index < process.argv.length; index++) {
        const arg = process.argv[index]
        if (arg && !arg.startsWith('-')) {
          entry = path.resolve(arg)
          break
        }
      }
      if (entry !== projectRoot) return
      app.setAsDefaultProtocolClient('magnet', process.execPath, [projectRoot])
    } else {
      app.setAsDefaultProtocolClient('magnet')
    }
  } catch (error) {
    console.error('[streami] could not register magnet handler', error)
  }
}

async function loadSettings () {
  settingsFile = path.join(dataDir, 'settings.json')
  try {
    const parsed = JSON.parse(await fs.readFile(settingsFile, 'utf8'))
    if (!parsed || typeof parsed !== 'object') return
    appSettings.closeToTray = parsed.closeToTray === true
    if (Number.isInteger(parsed.maxActiveDownloads)) {
      appSettings.maxActiveDownloads = Math.max(1, Math.min(5, parsed.maxActiveDownloads))
    }
    if (parsed.windowBounds && typeof parsed.windowBounds === 'object') {
      appSettings.windowBounds = parsed.windowBounds
    }
  } catch {}
}

async function saveSettings () {
  if (!settingsFile) return
  try {
    await fs.mkdir(dataDir, { recursive: true })
    const tempFile = `${settingsFile}.${process.pid}.tmp`
    await fs.writeFile(tempFile, JSON.stringify(appSettings, null, 2), 'utf8')
    await fs.rename(tempFile, settingsFile)
  } catch (error) {
    console.error('[streami] could not save settings', error)
  }
}

function showMainWindow () {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible() && mainWindow.webContents.isLoading()) return
  mainWindow.show()
  mainWindow.focus()
}

/** Restored bounds must still land on a connected display. */
function validWindowBounds (bounds) {
  if (!bounds || typeof bounds !== 'object') return null
  const { x, y, width, height } = bounds
  if (![x, y, width, height].every((value) => Number.isFinite(value))) return null
  if (width < 800 || height < 600) return null
  const visible = screen.getAllDisplays().some((display) => {
    const area = display.workArea
    return x < area.x + area.width && x + width > area.x && y < area.y + area.height && y + height > area.y
  })
  return visible ? { x, y, width, height } : null
}

function updateTray () {
  if (!appSettings.closeToTray) {
    if (tray) {
      tray.destroy()
      tray = null
    }
    return
  }
  if (tray) return
  try {
    const icon = nativeImage
      .createFromPath(path.join(projectRoot, 'assets', 'icon.png'))
      .resize({ width: 22, height: 22 })
    tray = new Tray(icon)
    tray.setToolTip('Streami')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show Streami', click: () => showMainWindow() },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() }
    ]))
    tray.on('click', () => showMainWindow())
  } catch (error) {
    // Without a tray the hidden window could never be reached again.
    console.error('[streami] tray is not available', error)
    tray = null
    appSettings.closeToTray = false
  }
}

async function readFileWithLimit (filePath, limit, tooLargeMessage) {
  const stat = await fs.stat(filePath)
  if (!stat.isFile()) throw new Error('That is not a file.')
  if (stat.size > limit) throw new Error(tooLargeMessage)
  return fs.readFile(filePath)
}

function cleanError (error, fallback = 'Something went wrong.') {
  const raw = typeof error === 'string' ? error : error?.message
  if (!raw) return fallback
  return String(raw).replace(/^Error:\s*/i, '').slice(0, 300)
}

function registerHandle (channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return { ok: false, error: 'This request came from an unknown window.' }
    }
    try {
      return { ok: true, data: await handler(...args) }
    } catch (error) {
      return { ok: false, error: cleanError(error) }
    }
  })
}

function registerIpc () {
  registerHandle('app:get-state', () => service.getSnapshot())

  registerHandle('app:open-downloads', async () => {
    await fs.mkdir(downloadDir, { recursive: true })
    const error = await shell.openPath(downloadDir)
    if (error) throw new Error(error)
    return true
  })

  registerHandle('app:open-data', async () => {
    await fs.mkdir(dataDir, { recursive: true })
    const error = await shell.openPath(dataDir)
    if (error) throw new Error(error)
    return true
  })

  registerHandle('cache:info', () => service.getCacheInfo())
  registerHandle('cache:clear', (target, options) => service.clearCache(target, options))

  registerHandle('settings:get', () => ({
    closeToTray: appSettings.closeToTray,
    maxActiveDownloads: appSettings.maxActiveDownloads
  }))
  registerHandle('settings:set', async (patch) => {
    if (patch && typeof patch.closeToTray === 'boolean') appSettings.closeToTray = patch.closeToTray
    if (patch && Number.isInteger(patch.maxActiveDownloads)) {
      appSettings.maxActiveDownloads = Math.max(1, Math.min(5, patch.maxActiveDownloads))
      if (service) service.setMaxActiveDownloads(appSettings.maxActiveDownloads)
    }
    updateTray()
    await saveSettings()
    return {
      closeToTray: appSettings.closeToTray,
      maxActiveDownloads: appSettings.maxActiveDownloads
    }
  })

  registerHandle('saved:toggle', (item, list) => service.toggleSavedTitle(item, list))
  registerHandle('torrent:add-magnet', (magnet, options) => service.addMagnet(magnet, options))

  registerHandle('torrent:open-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a torrent file',
      buttonLabel: 'Open torrent',
      properties: ['openFile'],
      filters: [{ name: 'Torrent files', extensions: ['torrent'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }

    const filePath = result.filePaths[0]
    const buffer = await readFileWithLimit(filePath, 20 * 1024 * 1024, 'This .torrent file is too large.')
    const added = await service.addTorrentFile(buffer)
    return { canceled: false, ...added }
  })

  registerHandle('torrent:add-file-buffer', (buffer) => {
    if (!(buffer instanceof ArrayBuffer) && !ArrayBuffer.isView(buffer)) {
      throw new Error('No torrent file data was provided.')
    }
    const bytes = buffer instanceof ArrayBuffer
      ? Buffer.from(new Uint8Array(buffer))
      : Buffer.from(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength))
    return service.addTorrentFile(bytes)
  })

  registerHandle('torrent:files', (infoHash) => service.getTorrentFiles(infoHash))
  registerHandle('torrent:stream', (infoHash, fileIndex, options) => service.streamFile(infoHash, fileIndex, options))
  registerHandle('torrent:download', (infoHash, fileIndices) => service.downloadFiles(infoHash, fileIndices))
  registerHandle('torrent:pause', (infoHash) => service.pauseDownload(infoHash))
  registerHandle('torrent:resume', (infoHash) => service.resumeDownload(infoHash))
  registerHandle('torrent:queue-move', (infoHash, direction) => service.moveDownloadInQueue(infoHash, direction))
  registerHandle('torrent:retry', (infoHash) => service.retryDownload(infoHash))
  registerHandle('torrent:retry-peers', (infoHash) => service.retryPeers(infoHash))
  registerHandle('torrent:remove', (infoHash) => service.removeTorrent(infoHash))
  registerHandle('library:add-local-video', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Add a video to your Library',
      buttonLabel: 'Add video',
      properties: ['openFile'],
      filters: [{
        name: 'Video files',
        extensions: ['mp4', 'm4v', 'mkv', 'webm', 'mov', 'ogv', 'ogm', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'm2ts', '3gp', '3g2', 'vob']
      }]
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const added = await service.addLocalVideo(result.filePaths[0])
    return { canceled: false, ...added }
  })
  registerHandle('library:delete', (id) => service.deleteLibraryItem(id))
  registerHandle('library:show-in-folder', (id) => {
    const filePath = service.getLibraryItemPath(id)
    shell.showItemInFolder(filePath)
    return true
  })
  registerHandle('library:media-info', (id, options) => service.getLibraryMediaInfo(id, options))
  registerHandle('playback:set-progress', (target, position, duration) => service.setPlaybackProgress(target, position, duration))

  // Allow leaving window fullscreen if the window manager entered it.
  registerHandle('window:set-fullscreen', (value) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    mainWindow.setFullScreen(Boolean(value))
    return mainWindow.isFullScreen()
  })

  registerHandle('window:minimize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    mainWindow.minimize()
    return true
  })

  registerHandle('window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    else mainWindow.maximize()
    return mainWindow.isMaximized()
  })

  registerHandle('window:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close()
    return true
  })

  registerHandle('subtitle:list', (target) => service.listSubtitles(target))
  registerHandle('subtitle:search-online', (target, options) => service.searchOnlineSubtitles(target, options))
  registerHandle('subtitle:load', (target, subtitleId) => service.loadSubtitle(target, subtitleId))
  registerHandle('subtitle:download-with-video', (target, payload) => service.downloadWithSubtitle(target, payload))
  registerHandle('subtitle:open-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a subtitle file',
      buttonLabel: 'Open subtitle',
      properties: ['openFile'],
      filters: [{ name: 'Subtitle files', extensions: ['srt', 'vtt', 'ass', 'ssa'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }
    const filePath = result.filePaths[0]
    const buffer = await readFileWithLimit(filePath, 10 * 1024 * 1024, 'That subtitle file is too large.')
    const subtitle = await service.subtitleFromFile(filePath, buffer)
    return { canceled: false, ...subtitle }
  })
  registerHandle('subtitle:save-file', async ({ name, vtt } = {}) => {
    const text = typeof vtt === 'string' ? vtt : ''
    if (!text) throw new Error('There is no subtitle to save.')
    if (text.length > 30 * 1024 * 1024) throw new Error('That subtitle is too large to save.')

    const safeName = path.basename(String(name || 'subtitle.vtt'))
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save subtitle',
      defaultPath: safeName.endsWith('.vtt') ? safeName : `${safeName}.vtt`,
      filters: [{ name: 'WebVTT subtitle', extensions: ['vtt'] }]
    })
    if (result.canceled || !result.filePath) return { canceled: true }
    await fs.writeFile(result.filePath, text, 'utf8')
    return { canceled: false, filePath: result.filePath }
  })

  // Catalog browsing talks to public metadata/index services from here, not
  // from the sandboxed renderer. net.fetch uses Chromium's networking stack,
  // which handles proxies and IPv6 fallback better than Node's fetch.
  const catalog = createCatalogService({ fetchImpl: (url, init) => net.fetch(url, init) })
  const anime = createAnimeService({ fetchImpl: (url, init) => net.fetch(url, init) })
  registerHandle('catalog:list', (mediaType, catalogId, genre) => catalog.fetchCatalog(mediaType, catalogId, genre))
  registerHandle('catalog:list-page', (mediaType, catalogId, genre, options) => catalog.fetchCatalogPage(mediaType, catalogId, genre, options))
  registerHandle('catalog:search', (mediaType, query, genre) => catalog.searchCatalog(mediaType, query, genre))
  registerHandle('catalog:meta', (mediaType, imdbId) => catalog.fetchMeta(mediaType, imdbId))
  registerHandle('catalog:streams', (videoId) => catalog.fetchStreams(videoId))
  registerHandle('anime:list', (options) => anime.listAnime(options))
  registerHandle('anime:list-page', (options) => anime.listAnimePage(options))
  registerHandle('anime:meta', (id) => anime.getAnimeMeta(id))
}

function createWindow () {
  const savedBounds = validWindowBounds(appSettings.windowBounds)
  mainWindow = new BrowserWindow({
    ...(savedBounds || { width: 1360, height: 880 }),
    minWidth: 1060,
    minHeight: 700,
    show: false,
    title: 'Streami',
    backgroundColor: '#f7f7f7',
    icon: path.join(projectRoot, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  })

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) event.preventDefault()
  })
  mainWindow.webContents.on('did-start-loading', () => {
    rendererReady = false
  })
  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true
    flushPendingMagnets()
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
    if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' })
  })

  // Keep the renderer's fullscreen layout in sync with the actual window state,
  // including when the window manager leaves fullscreen on its own.
  mainWindow.on('enter-full-screen', () => sendToWindow('window:fullscreen', true))
  mainWindow.on('leave-full-screen', () => sendToWindow('window:fullscreen', false))
  let wasWindowFullscreen = false
  mainWindow.on('enter-html-full-screen', () => {
    wasWindowFullscreen = mainWindow.isFullScreen()
    if (!wasWindowFullscreen) mainWindow.setFullScreen(true)
    sendToWindow('window:fullscreen', true)
  })
  mainWindow.on('leave-html-full-screen', () => {
    if (!wasWindowFullscreen && mainWindow.isFullScreen()) mainWindow.setFullScreen(false)
    sendToWindow('window:fullscreen', wasWindowFullscreen)
  })

  // On Linux the Chromium fullscreen control can wait indefinitely for
  // HTML fullscreen. Use window fullscreen for that native control.
  if (process.platform === 'linux') {
    mainWindow.webContents.on('input-event', (_event, input) => {
      if (input.type !== 'mouseUp' || input.button !== 'left') return
      const contents = mainWindow?.webContents
      if (!contents || contents.isDestroyed()) return
      const zoom = contents.getZoomFactor()
      const point = { x: input.x / zoom, y: input.y / zoom }
      contents.executeJavaScript(`(() => {
        if (document.fullscreenElement) return false
        const { x, y } = ${JSON.stringify(point)}
        return [...document.querySelectorAll('video[controls]')].some(video => {
          const rect = video.getBoundingClientRect()
          return document.elementFromPoint(x, y) === video &&
            rect.width > 0 && rect.height > 0 &&
            x >= rect.right - 112 && x <= rect.right - 64 &&
            y >= rect.bottom - 80 && y <= rect.bottom - 32
        })
      })()`).then((hit) => {
        if (!hit) return
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setFullScreen(!mainWindow.isFullScreen())
        }
      }).catch(() => {})
    })
  }

  mainWindow.on('closed', () => {
    mainWindow = null
    rendererReady = false
  })

  // "Close to tray": hide instead of closing when the tray exists, so the app
  // keeps running (and downloads keep going) until Quit is chosen.
  mainWindow.on('close', (event) => {
    if (!appSettings.closeToTray || quitting || !tray) return
    event.preventDefault()
    mainWindow.hide()
  })

  // Remember the window size/position (not when maximized or fullscreen).
  let boundsTimer = null
  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return
    appSettings.windowBounds = mainWindow.getBounds()
    saveSettings()
  }
  const schedulePersistBounds = () => {
    clearTimeout(boundsTimer)
    boundsTimer = setTimeout(persistBounds, 600)
  }
  mainWindow.on('resize', schedulePersistBounds)
  mainWindow.on('move', schedulePersistBounds)
  mainWindow.on('close', () => {
    clearTimeout(boundsTimer)
    persistBounds()
  })

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))
}

async function start () {
  await app.whenReady()
  app.setAppUserModelId('app.streami.desktop')
  registerMagnetProtocol()

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))

  const directories = resolveDirectories()
  downloadDir = directories.downloadDir
  dataDir = directories.dataDir
  await loadSettings()

  service = new TorrentService({
    dataDir: directories.dataDir,
    downloadDir: directories.downloadDir,
    appVersion: app.getVersion(),
    maxActiveDownloads: appSettings.maxActiveDownloads,
    fetchImpl: (url, init) => net.fetch(url, init)
  })

  service.on('update', (snapshot) => sendToWindow('state:update', snapshot))
  service.on('notice', (notice) => sendToWindow('notice', notice))

  registerIpc()

  try {
    await service.init()
  } catch (error) {
    console.error('[streami] failed to start', error)
    dialog.showErrorBox('Streami could not start', cleanError(error, 'The torrent engine could not start.'))
    app.quit()
    return
  }

  for (const magnet of collectMagnetUrls(process.argv)) queueMagnet(magnet)
  createWindow()
  updateTray()
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, commandLine) => {
    showMainWindow()
    for (const magnet of collectMagnetUrls(commandLine)) queueMagnet(magnet)
  })

  app.on('open-url', (event, url) => {
    event.preventDefault()
    queueMagnet(url)
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', (event) => {
    if (quitting || !service) return
    event.preventDefault()
    quitting = true
    const activeService = service
    service = null
    Promise.race([
      activeService.destroy(),
      new Promise((resolve) => setTimeout(resolve, 5500))
    ])
      .catch((error) => console.error('[streami] shutdown cleanup failed', error))
      .finally(() => app.quit())
  })

  start().catch((error) => {
    console.error('[streami] startup failed', error)
    dialog.showErrorBox('Streami could not start', cleanError(error))
    app.quit()
  })
}
