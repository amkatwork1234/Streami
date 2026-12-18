import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { TorrentService } from './torrent-service.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..', '..')
const isDev = process.argv.includes('--dev')
const isMac = process.platform === 'darwin'

let mainWindow = null
let service = null
let quitting = false
let downloadDir = null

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

  registerHandle('torrent:add-magnet', (magnet) => service.addMagnet(magnet))

  registerHandle('torrent:open-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Open a torrent file',
      buttonLabel: 'Open torrent',
      properties: ['openFile'],
      filters: [{ name: 'Torrent files', extensions: ['torrent'] }]
    })
    if (result.canceled || result.filePaths.length === 0) return { canceled: true }

    const filePath = result.filePaths[0]
    const buffer = await fs.readFile(filePath)
    const added = await service.addTorrentFile(buffer)
    return { canceled: false, ...added }
  })

  registerHandle('torrent:stream', (infoHash, fileIndex) => service.streamFile(infoHash, fileIndex))
  registerHandle('torrent:download', (infoHash, fileIndices) => service.downloadFiles(infoHash, fileIndices))
  registerHandle('torrent:pause', (infoHash) => service.pauseDownload(infoHash))
  registerHandle('torrent:resume', (infoHash) => service.resumeDownload(infoHash))
  registerHandle('torrent:remove', (infoHash) => service.removeTorrent(infoHash))
  registerHandle('library:delete', (id) => service.deleteLibraryItem(id))
}

function createWindow () {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1060,
    minHeight: 700,
    show: false,
    title: 'Streami',
    backgroundColor: '#0a0c12',
    icon: path.join(projectRoot, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? {}
      : {
          titleBarOverlay: {
            color: '#0a0c12',
            symbolColor: '#cfd5e4',
            height: 44
          }
        }),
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

  mainWindow.once('ready-to-show', () => {
    mainWindow.show()
    if (isDev) mainWindow.webContents.openDevTools({ mode: 'detach' })
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'))
}

async function start () {
  await app.whenReady()
  app.setAppUserModelId('app.streami.desktop')

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))

  const directories = resolveDirectories()
  downloadDir = directories.downloadDir

  service = new TorrentService({
    dataDir: directories.dataDir,
    downloadDir: directories.downloadDir,
    appVersion: app.getVersion()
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

  createWindow()
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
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
