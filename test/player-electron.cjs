// Isolated Electron playback check using the real app and a local seeder.
// Run with: electron --no-sandbox test/player-electron.cjs
const { app } = require('electron')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'streami-player-'))
fs.mkdirSync(path.join(temp, 'profile'))
app.setPath('userData', path.join(temp, 'profile'))
process.env.STREAMI_DATA_DIR = path.join(temp, 'data')
process.env.STREAMI_DOWNLOAD_DIR = path.join(temp, 'downloads')
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
app.on('will-quit', () => {
  fs.rmSync(temp, { recursive: true, force: true })
  if (process.exitCode) app.exit(process.exitCode)
})
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }))

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const load = (file) => import(pathToFileURL(path.join(root, file)))

async function main () {
  const ffmpeg = process.env.STREAMI_FFMPEG || path.join(root, 'vendor/ffmpeg/linux-x64/ffmpeg')
  const sample = path.join(temp, 'fixture.mkv')
  const result = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=16:size=160x90:rate=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '12', '-c:a', 'ac3', '-shortest', sample
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  fs.mkdirSync(path.join(temp, 'downloads'), { recursive: true })
  fs.mkdirSync(path.join(temp, 'data'), { recursive: true })
  fs.copyFileSync(sample, path.join(temp, 'downloads', 'fixture.mkv'))
  fs.writeFileSync(path.join(temp, 'data', 'state.json'), JSON.stringify({
    version: 1,
    downloads: [],
    library: [{
      id: 'fixture:0', infoHash: 'fixture', fileIndex: 0, title: 'Downloaded fixture',
      fileName: 'fixture.mkv', relativePath: 'fixture.mkv', size: fs.statSync(sample).size,
      mediaType: 'video', addedAt: new Date().toISOString()
    }]
  }))

  const { default: WebTorrent } = await load('node_modules/webtorrent/index.js')
  const { default: Tracker } = await load('node_modules/bittorrent-tracker/server.js')
  const tracker = new Tracker({ udp: false, ws: false, stats: false })
  await new Promise((resolve) => tracker.listen(0, '127.0.0.1', resolve))
  const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`
  const seeder = new WebTorrent({
    dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false,
    tracker: { announce: [announce] }
  })
  const seeded = await new Promise((resolve, reject) => {
    const torrent = seeder.seed(fs.readFileSync(sample), { name: 'fixture.x265.mkv', announce: [announce] }, resolve)
    torrent.on('error', reject)
  })

  app.on('browser-window-created', (_event, win) => {
    win.webContents.once('did-finish-load', async () => {
      const run = (code) => win.webContents.executeJavaScript(code, true)
      try {
        await wait(500)
        const added = await run(`window.streami.addMagnet(${JSON.stringify(seeded.magnetURI)})`)
        assert.equal(added.ok, true)
        let ready = false
        for (let attempt = 0; attempt < 150 && !ready; attempt++) {
          await wait(200)
          const state = await run('window.streami.getState()')
          ready = state.data.torrents.some((torrent) => torrent.ready)
        }
        assert.ok(ready, 'local torrent metadata')
        await wait(1200)
        await run("document.querySelector('[data-action=stream-file]').click()")
        let playing = false
        for (let attempt = 0; attempt < 100 && !playing; attempt++) {
          await wait(200)
          playing = await run("document.querySelector('#stream-video').currentTime > 1")
        }
        assert.ok(playing, 'real media playback starts')
        let first = ''
        for (let attempt = 0; attempt < 100 && !first.includes('0:'); attempt++) {
          first = await run("document.querySelector('#stream-remaining').textContent")
          if (!first.includes('0:')) await wait(200)
        }
        const playback = await run("({ source: document.querySelector('#stream-video').currentSrc, duration: document.querySelector('#stream-video').duration })")
        assert.ok(playback.source.startsWith('blob:'), 'duration upgrade uses MSE')
        assert.match(first, /\d+:\d+ remaining/)
        await run("document.querySelector('#stream-video').currentTime = 6")
        await wait(800)
        const afterSeek = await run("document.querySelector('#stream-remaining').textContent")
        const seekTime = await run("document.querySelector('#stream-video').currentTime")
        assert.ok(seekTime >= 6 && seekTime < 9, 'seek reaches the requested time')
        assert.notEqual(afterSeek, first)
        const nativeControls = await run("({ controls: document.querySelector('#stream-video').controls, disabled: document.querySelector('#stream-video').controlsList.contains('nofullscreen'), custom: !!document.querySelector('[data-action=toggle-fullscreen]') })")
        assert.ok(nativeControls.controls && !nativeControls.disabled && !nativeControls.custom, 'native controls are enabled')
        const clickNativeFullscreen = async () => {
          const rect = await run("(() => { const r = document.querySelector('#stream-video').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height } })()")
          const x = Math.round(rect.x + rect.width - 90)
          const y = Math.round(rect.y + rect.height - 60)
          win.webContents.sendInputEvent({ type: 'mouseMove', x, y })
          await wait(400)
          win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
          win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
          for (let attempt = 0; attempt < 50; attempt++) {
            await wait(20)
            if (win.isFullScreen() === expectedFullscreen) return
          }
          throw new Error('Fullscreen transition timed out')
        }
        let expectedFullscreen = true
        await clickNativeFullscreen()
        const fullscreen = await run(`({
          active: document.body.classList.contains('is-player-fullscreen'),
          bars: [...document.querySelectorAll('#view-player .now-bar, #view-player .subtitle-bar')]
            .every(el => getComputedStyle(el).display === 'none'),
          stage: document.querySelector('#stream-video').getBoundingClientRect().height,
          viewport: innerHeight
        })`)
        assert.ok(win.isFullScreen() && fullscreen.active, 'native button enters fullscreen')
        assert.ok(fullscreen.bars, 'fullscreen hides information bars')
        assert.ok(Math.abs(fullscreen.stage - fullscreen.viewport) < 2, 'video fills fullscreen')
        expectedFullscreen = false
        await clickNativeFullscreen()
        assert.equal(win.isFullScreen(), false)
        await run("document.querySelector('[data-action=nav-library]').click()")
        await wait(400)
        await run("document.querySelector('[data-action=play-local]').click()")
        let localTime = 0
        for (let attempt = 0; attempt < 100 && localTime < 1; attempt++) {
          await wait(200)
          localTime = await run("document.querySelector('#local-video').currentTime")
        }
        assert.ok(localTime >= 1, 'downloaded video plays')
        const localDuration = await run("document.querySelector('#local-video').duration")
        assert.ok(localDuration >= 15 && localDuration < 18, 'downloaded player uses the full duration')
        const localRemaining = await run("document.querySelector('#local-remaining').textContent")
        assert.match(localRemaining, /\d+:\d+ remaining/, 'downloaded video has a remaining time')
        await run("document.querySelector('#local-video').currentTime = 10")
        await wait(1200)
        assert.ok(await run("document.querySelector('#local-video').currentTime >= 10"), 'downloaded video seeks')
        assert.notEqual(await run("document.querySelector('#local-remaining').textContent"), localRemaining)
        console.log('Player check passed', { first, afterSeek, playback, fullscreen, localRemaining })
      } catch (error) {
        console.error('Player check failed', error)
        process.exitCode = 1
      }
      await new Promise((resolve) => seeder.destroy(resolve))
      await new Promise((resolve) => tracker.close(resolve))
      app.quit()
    })
  })
  await load('src/main/main.js')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
  app.quit()
})
