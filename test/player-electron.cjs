// Isolated Electron playback check using the real app and a local seeder.
// Run with: electron --no-sandbox test/player-electron.cjs
const { app, session, shell } = require('electron')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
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
const removeTemp = () => fs.rmSync(temp, { recursive: true, force: true })
const removeTempLater = () => {
  try {
    const child = spawn(process.execPath, ['-e', `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(temp)}, { recursive: true, force: true }), 1000)`], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    })
    child.unref()
  } catch {}
}
app.on('will-quit', () => {
  removeTemp()
  removeTempLater()
  if (process.exitCode) app.exit(process.exitCode)
})
process.on('exit', removeTemp)

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const load = (file) => import(pathToFileURL(path.join(root, file)))
const revealedPaths = []
shell.showItemInFolder = (filePath) => { revealedPaths.push(filePath) }

async function main () {
  const ffmpeg = process.env.STREAMI_FFMPEG || path.join(
    root, 'vendor', 'ffmpeg', `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  )
  const sample = path.join(temp, 'fixture.mkv')
  const result = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=16:size=160x90:rate=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '12', '-c:a', 'ac3', '-shortest', sample
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const multiAudio = path.join(temp, 'multi-audio.mp4')
  const multiResult = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=16:size=160x90:rate=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=16',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '12', '-c:a', 'aac', '-t', '16', multiAudio
  ], { encoding: 'utf8' })
  assert.equal(multiResult.status, 0, multiResult.stderr)
  fs.mkdirSync(path.join(temp, 'downloads'), { recursive: true })
  fs.mkdirSync(path.join(temp, 'data'), { recursive: true })
  const fixtureSize = fs.statSync(sample).size
  const fixtureNames = ['fixture.mkv', 'fixture2.mkv', 'fixture3.mkv', 'movie.mkv', 'movie2.mkv']
  for (const name of fixtureNames) fs.copyFileSync(sample, path.join(temp, 'downloads', name))
  const externalDir = path.join(temp, 'external')
  fs.mkdirSync(externalDir, { recursive: true })
  const localMoviePath = path.join(externalDir, 'Local Movie.mp4')
  const localEmbeddedSrt = path.join(temp, 'local-embedded.srt')
  fs.writeFileSync(localEmbeddedSrt, '1\n00:00:01,000 --> 00:00:03,000\nEmbedded local subtitle\n')
  const localMux = spawnSync(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', multiAudio, '-i', localEmbeddedSrt,
    '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'mov_text',
    '-metadata:s:s:0', 'language=eng', localMoviePath
  ], { encoding: 'utf8' })
  assert.equal(localMux.status, 0, localMux.stderr)
  const localMovieSize = fs.statSync(localMoviePath).size
  const localSidecarPath = path.join(externalDir, 'Local Movie.en.srt')
  fs.writeFileSync(localSidecarPath, '1\n00:00:01,000 --> 00:00:03,000\nLocal movie subtitle\n')
  const seriesAddedAt = '2026-01-01T00:00:00.000Z'
  fs.writeFileSync(path.join(temp, 'data', 'state.json'), JSON.stringify({
    version: 1,
    downloads: [],
    library: [
      { id: 'fixture:0', infoHash: 'fixture', fileIndex: 0, title: 'Episode one', fileName: 'fixture.mkv', relativePath: 'fixture.mkv', size: fixtureSize, mediaType: 'video', entityId: 'tt-test', entityType: 'series', entityTitle: 'Test Series', season: 1, episode: 1, addedAt: seriesAddedAt },
      { id: 'fixture:1', infoHash: 'fixture', fileIndex: 1, title: 'Episode two', fileName: 'fixture2.mkv', relativePath: 'fixture2.mkv', size: fixtureSize, mediaType: 'video', entityId: 'tt-test', entityType: 'series', entityTitle: 'Test Series', season: 1, episode: 2, addedAt: seriesAddedAt },
      { id: 'fixture:2', infoHash: 'fixture', fileIndex: 2, title: 'Episode three', fileName: 'fixture3.mkv', relativePath: 'fixture3.mkv', size: fixtureSize, mediaType: 'video', entityId: 'tt-test', entityType: 'series', entityTitle: 'Test Series', season: 1, episode: 3, addedAt: seriesAddedAt },
      { id: 'movie:0', infoHash: 'movie', fileIndex: 0, title: 'Zeta Movie', fileName: 'movie.mkv', relativePath: 'movie.mkv', size: fixtureSize, mediaType: 'video', entityId: 'tt-zeta', entityType: 'movie', entityTitle: 'Zeta Movie', addedAt: '2026-01-03T00:00:00.000Z' },
      { id: 'movie:1', infoHash: 'movie', fileIndex: 1, title: 'Alpha Movie', fileName: 'movie2.mkv', relativePath: 'movie2.mkv', size: fixtureSize, mediaType: 'video', entityId: 'tt-alpha', entityType: 'movie', entityTitle: 'Alpha Movie', addedAt: '2026-01-02T00:00:00.000Z' },
      { id: 'local:test', infoHash: 'localtest', fileIndex: 0, source: 'local', localPath: localMoviePath, title: 'Local Movie', fileName: 'Local Movie.mp4', relativePath: '', size: localMovieSize, mediaType: 'video', addedAt: '2025-12-31T00:00:00.000Z' }
    ]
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
  const seedDir = path.join(temp, 'seed')
  fs.mkdirSync(seedDir, { recursive: true })
  fs.copyFileSync(sample, path.join(seedDir, 'episode1.mkv'))
  fs.copyFileSync(sample, path.join(seedDir, 'episode2.mkv'))
  const seeded = await new Promise((resolve, reject) => {
    const torrent = seeder.seed(seedDir, { announce: [announce] }, resolve)
    torrent.on('error', reject)
  })
  const seedDir2 = path.join(temp, 'seed2')
  fs.mkdirSync(seedDir2, { recursive: true })
  fs.writeFileSync(path.join(seedDir2, 'drop-magnet.txt'), 'drag and drop magnet test')
  const secondSeeded = await new Promise((resolve, reject) => {
    const torrent = seeder.seed(seedDir2, { announce: [announce] }, resolve)
    torrent.on('error', reject)
  })
  const queueFixtures = []
  for (const name of ['queue-a.mp4', 'queue-b.mp4', 'queue-c.mp4']) {
    const dir = path.join(temp, `queue-seed-${name}`)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), `queue test ${name}`)
    const torrent = await new Promise((resolve, reject) => {
      const seeded = seeder.seed(dir, { announce: [announce] }, resolve)
      seeded.on('error', reject)
    })
    queueFixtures.push({
      hash: String(torrent.infoHash).toLowerCase(),
      base64: Buffer.from(torrent.torrentFile).toString('base64')
    })
    await new Promise((resolve) => seeder.remove(torrent, { destroyStore: false }, resolve))
  }

  app.on('browser-window-created', (_event, win) => {
    win.webContents.once('did-finish-load', async () => {
      const run = (code) => win.webContents.executeJavaScript(code, true)
      try {
        await wait(500)
        await run("localStorage.setItem('streami-subtitle-language', 'en')")
        const torrentBase64 = Buffer.from(seeded.torrentFile).toString('base64')
        const torrentDrop = await run(`(async () => {
          const bytes = Uint8Array.from(atob(${JSON.stringify(torrentBase64)}), (char) => char.charCodeAt(0))
          const file = new File([bytes], 'dropped.torrent', { type: 'application/x-bittorrent' })
          const transfer = new DataTransfer()
          transfer.items.add(file)
          window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: transfer, bubbles: true, cancelable: true }))
          const shown = !document.querySelector('#drop-overlay').classList.contains('hidden')
          window.dispatchEvent(new DragEvent('dragleave', { dataTransfer: transfer, bubbles: true, cancelable: true }))
          const hiddenAfterLeave = document.querySelector('#drop-overlay').classList.contains('hidden')
          window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
          return { shown, hiddenAfterLeave }
        })()`)
        assert.equal(torrentDrop.shown, true, 'dragging a .torrent file shows the drop overlay')
        assert.equal(torrentDrop.hiddenAfterLeave, true, 'leaving the window hides the drop overlay')
        let droppedReady = false
        for (let attempt = 0; attempt < 150 && !droppedReady; attempt++) {
          await wait(200)
          const state = await run('window.streami.getState()')
          droppedReady = state.data.torrents.some((torrent) => torrent.infoHash === seeded.infoHash && torrent.ready)
        }
        assert.ok(droppedReady, 'dropped .torrent file adds the torrent')
        const magnetDrop = await run(`(() => {
          const transfer = new DataTransfer()
          transfer.setData('text/plain', 'Download this: ' + ${JSON.stringify(secondSeeded.magnetURI)})
          window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: transfer, bubbles: true, cancelable: true }))
          const shown = !document.querySelector('#drop-overlay').classList.contains('hidden')
          window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
          return { shown }
        })()`)
        assert.equal(magnetDrop.shown, true, 'dragging magnet text shows the drop overlay')
        let magnetReady = false
        for (let attempt = 0; attempt < 150 && !magnetReady; attempt++) {
          await wait(200)
          const state = await run('window.streami.getState()')
          magnetReady = state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash && torrent.ready)
        }
        assert.ok(magnetReady, 'dropped magnet text adds the torrent')
        await run(`window.streami.removeTorrent(${JSON.stringify(secondSeeded.infoHash)})`)
        let secondGone = false
        for (let attempt = 0; attempt < 50 && !secondGone; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          secondGone = !state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash)
        }
        assert.ok(secondGone, 'magnet drop test torrent is removed')
        await run("document.querySelector('[data-action=nav-library]').click()")
        await wait(300)
        app.emit('second-instance', {}, [process.execPath, '--no-sandbox', secondSeeded.magnetURI])
        let protocolReady = false
        for (let attempt = 0; attempt < 150 && !protocolReady; attempt++) {
          await wait(200)
          const state = await run('window.streami.getState()')
          protocolReady = state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash && torrent.ready)
        }
        assert.ok(protocolReady, 'second-instance magnet opens in the app')
        let protocolView = ''
        for (let attempt = 0; attempt < 50 && protocolView !== 'discover'; attempt++) {
          await wait(100)
          protocolView = await run("document.querySelector('#view-discover').classList.contains('hidden') ? '' : 'discover'")
        }
        assert.equal(protocolView, 'discover', 'external magnet switches to Browse')
        await run(`window.streami.removeTorrent(${JSON.stringify(secondSeeded.infoHash)})`)
        let protocolGone = false
        for (let attempt = 0; attempt < 50 && !protocolGone; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          protocolGone = !state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash)
        }
        assert.ok(protocolGone, 'second-instance test torrent is removed')
        await run("document.querySelector('[data-action=nav-library]').click()")
        await wait(300)
        app.emit('open-url', { preventDefault () {} }, secondSeeded.magnetURI)
        let openUrlReady = false
        for (let attempt = 0; attempt < 150 && !openUrlReady; attempt++) {
          await wait(200)
          const state = await run('window.streami.getState()')
          openUrlReady = state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash && torrent.ready)
        }
        assert.ok(openUrlReady, 'open-url magnet opens in the app')
        let openUrlView = ''
        for (let attempt = 0; attempt < 50 && openUrlView !== 'discover'; attempt++) {
          await wait(100)
          openUrlView = await run("document.querySelector('#view-discover').classList.contains('hidden') ? '' : 'discover'")
        }
        assert.equal(openUrlView, 'discover', 'open-url magnet switches to Browse')
        await run(`window.streami.removeTorrent(${JSON.stringify(secondSeeded.infoHash)})`)
        let openUrlGone = false
        for (let attempt = 0; attempt < 50 && !openUrlGone; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          openUrlGone = !state.data.torrents.some((torrent) => torrent.infoHash === secondSeeded.infoHash)
        }
        assert.ok(openUrlGone, 'open-url test torrent is removed')
        await run(`(() => {
          const transfer = new DataTransfer()
          transfer.items.add(new File(['not a torrent'], 'notes.txt', { type: 'text/plain' }))
          window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
        })()`)
        await wait(100)
        const invalidDrop = await run("document.querySelector('.toast-error')?.textContent || ''")
        assert.match(invalidDrop, /Drop a \.torrent file or a magnet link\./, 'dropping an unsupported file explains what to drop')
        await run("[...document.querySelectorAll('.toast-x')].forEach((button) => button.click())")
        await wait(300)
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
        let playback = { source: '', duration: 0 }
        for (let attempt = 0; attempt < 100 && !(playback.source.startsWith('blob:') && playback.duration > 0); attempt++) {
          await wait(200)
          playback = await run("({ source: document.querySelector('#stream-video').currentSrc, duration: document.querySelector('#stream-video').duration })")
        }
        assert.ok(playback.source.startsWith('blob:'), 'duration upgrade uses MSE')
        assert.ok(Number.isFinite(playback.duration) && playback.duration > 0, 'MSE declares the probed duration')
        let streamSub = ''
        for (let attempt = 0; attempt < 50 && !/AC3 → AAC/.test(streamSub); attempt++) {
          await wait(200)
          streamSub = await run("document.querySelector('#stream-sub').textContent")
        }
        assert.match(streamSub, /AC3 → AAC/, 'playback info names the audio conversion')
        assert.doesNotMatch(streamSub, /seeking limited/, 'MSE playback should not claim seeking is limited')
        const streamSpeed = await run(`(() => {
          const select = document.querySelector('#stream-speed-select')
          const video = document.querySelector('#stream-video')
          const localVideo = document.querySelector('#local-video')
          const initial = { value: select.value, rate: video.playbackRate, options: [...select.options].map((option) => option.value) }
          select.value = '1.5'
          select.dispatchEvent(new Event('change', { bubbles: true }))
          const afterSelect = { rate: video.playbackRate, localRate: localVideo.playbackRate, stored: localStorage.getItem('streami-playback-rate') }
          document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }))
          const afterFaster = video.playbackRate
          document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }))
          const afterSlower = video.playbackRate
          document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }))
          const afterReset = { rate: video.playbackRate, value: select.value, stored: localStorage.getItem('streami-playback-rate') }
          return { initial, afterSelect, afterFaster, afterSlower, afterReset }
        })()`)
        assert.equal(streamSpeed.initial.value, '1', 'stream speed defaults to 1x')
        assert.equal(streamSpeed.initial.rate, 1, 'stream video starts at 1x')
        assert.deepEqual(streamSpeed.initial.options, ['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2'], 'speed selector covers 0.5x–2x')
        assert.equal(streamSpeed.afterSelect.rate, 1.5, 'speed selector changes stream playback rate')
        assert.equal(streamSpeed.afterSelect.localRate, 1.5, 'speed selector applies to both players')
        assert.equal(streamSpeed.afterSelect.stored, '1.5', 'speed is stored')
        assert.equal(streamSpeed.afterFaster, 1.75, '] increases playback speed')
        assert.equal(streamSpeed.afterSlower, 1.5, '[ decreases playback speed')
        assert.equal(streamSpeed.afterReset.rate, 1, '0 resets playback speed')
        assert.equal(streamSpeed.afterReset.value, '1', 'reset updates the speed selector')
        assert.equal(streamSpeed.afterReset.stored, '1', 'reset stores 1x')
        await run("document.querySelector('#stream-pip-button').click()")
        let streamPip = false
        for (let attempt = 0; attempt < 50 && !streamPip; attempt++) {
          await wait(100)
          streamPip = await run("document.pictureInPictureElement === document.querySelector('#stream-video')")
        }
        assert.ok(streamPip, 'Stream player enters Picture-in-Picture')
        const streamPipState = await run("({ pressed: document.querySelector('#stream-pip-button').getAttribute('aria-pressed'), active: document.querySelector('#stream-pip-button').classList.contains('is-active'), title: document.querySelector('#stream-pip-button').title })")
        assert.equal(streamPipState.pressed, 'true')
        assert.equal(streamPipState.active, true)
        assert.equal(streamPipState.title, 'Exit Picture-in-Picture')
        await run("document.querySelector('#stream-pip-button').click()")
        let streamPipExited = false
        for (let attempt = 0; attempt < 50 && !streamPipExited; attempt++) {
          await wait(100)
          streamPipExited = await run("document.pictureInPictureElement === null")
        }
        assert.ok(streamPipExited, 'Stream player exits Picture-in-Picture')
        assert.equal(await run("document.querySelector('#stream-pip-button').getAttribute('aria-pressed')"), 'false')
        await run("[...document.querySelectorAll('.toast-x')].forEach((button) => button.click())")
        await wait(300)
        const tweak = await run(`(() => {
          const playerBtn = document.querySelector('#view-player [data-action="subtitle-tweak"][data-kind="position"][data-delta="2"]')
          const settingsBtn = document.querySelector('#view-settings [data-action="subtitle-tweak"][data-kind="position"][data-delta="2"]')
          playerBtn.click()
          const playerAfter = document.querySelector('#view-player .subtitle-position-value').textContent
          const settingsAfterPlayer = document.querySelector('#view-settings .subtitle-position-value').textContent
          settingsBtn.click()
          const settingsAfter = document.querySelector('#view-settings .subtitle-position-value').textContent
          const playerAfterSettings = document.querySelector('#view-player .subtitle-position-value').textContent
          return { playerAfter, settingsAfterPlayer, settingsAfter, playerAfterSettings }
        })()`)
        assert.equal(tweak.playerAfter, '12%', 'player tweak updates the player value')
        assert.equal(tweak.settingsAfterPlayer, '10%', 'player tweak must not change the global setting')
        assert.equal(tweak.settingsAfter, '12%', 'settings tweak updates the global value')
        assert.equal(tweak.playerAfterSettings, '12%', 'player keeps its per-target value')
        await run("document.querySelector('#stream-video').currentTime = 6")
        await wait(800)
        const seekTime = await run("document.querySelector('#stream-video').currentTime")
        assert.ok(seekTime >= 6 && seekTime < 9, 'seek reaches the requested time')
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
        await wait(500)
        expectedFullscreen = false
        await clickNativeFullscreen()
        assert.equal(win.isFullScreen(), false)
        const streamBeforeClose = await run("document.querySelector('#stream-video').currentTime")
        await run("document.querySelector('[data-action=close-player]').click()")
        await wait(600)
        let resumeLabel = ''
        for (let attempt = 0; attempt < 30 && !/Resume \d+:\d+/.test(resumeLabel); attempt++) {
          await wait(200)
          resumeLabel = await run("document.querySelector('#torrent-list').textContent")
        }
        assert.match(resumeLabel, /Resume \d+:\d+/, 'torrent file row shows the saved position')
        await run("document.querySelector('[data-action=stream-file]').click()")
        let resumedStream = 0
        for (let attempt = 0; attempt < 100 && resumedStream < Math.max(1, streamBeforeClose - 2); attempt++) {
          await wait(200)
          resumedStream = await run("document.querySelector('#stream-video').currentTime")
        }
        assert.ok(resumedStream >= Math.max(1, streamBeforeClose - 2), 'torrent stream resumes from the saved position')
        await run("document.querySelector('#stream-video').currentTime = 15.5")
        let streamNextUp = null
        for (let attempt = 0; attempt < 100 && !streamNextUp; attempt++) {
          await wait(200)
          streamNextUp = await run(`(() => {
            const overlay = document.querySelector('#stream-next-up')
            if (!overlay || overlay.classList.contains('hidden')) return null
            return { text: overlay.textContent, title: overlay.querySelector('.next-up-title')?.textContent || '' }
          })()`)
        }
        assert.ok(streamNextUp, 'ended torrent file offers the next file')
        assert.equal(streamNextUp.title, 'episode2.mkv')
        await run("document.querySelector('#stream-next-up [data-action=play-next]').click()")
        let streamNextPlayed = false
        for (let attempt = 0; attempt < 100 && !streamNextPlayed; attempt++) {
          await wait(200)
          streamNextPlayed = await run("document.querySelector('#stream-title').textContent === 'episode2' && document.querySelector('#stream-video').currentTime > 0.5")
        }
        assert.ok(streamNextPlayed, 'Play next starts the next torrent file')
        await run("document.querySelector('[data-action=nav-library]').click()")
        await wait(400)
        assert.equal(await run("Boolean(document.querySelector('[data-action=add-local-video]'))"), true, 'Library offers Add video')
        await run("document.querySelector('[data-action=toggle-series]').click()")
        await wait(200)
        await run("document.querySelector('[data-action=play-local][data-id=\"fixture:0\"]').click()")
        let localTime = 0
        for (let attempt = 0; attempt < 100 && localTime < 1; attempt++) {
          await wait(200)
          localTime = await run("document.querySelector('#local-video').currentTime")
        }
        assert.ok(localTime >= 1, 'downloaded video plays')
        const localSpeed = await run(`(() => {
          const select = document.querySelector('#local-speed-select')
          const video = document.querySelector('#local-video')
          const initial = { value: select.value, rate: video.playbackRate }
          select.value = '0.75'
          select.dispatchEvent(new Event('change', { bubbles: true }))
          const afterSelect = video.playbackRate
          document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }))
          const afterFaster = video.playbackRate
          document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }))
          const afterReset = { rate: video.playbackRate, value: select.value }
          return { initial, afterSelect, afterFaster, afterReset }
        })()`)
        assert.equal(localSpeed.initial.value, '1', 'Watch speed defaults to 1x')
        assert.equal(localSpeed.initial.rate, 1, 'Watch video starts at 1x')
        assert.equal(localSpeed.afterSelect, 0.75, 'Watch speed selector changes playback rate')
        assert.equal(localSpeed.afterFaster, 1, '] increases Watch playback speed')
        assert.equal(localSpeed.afterReset.rate, 1, '0 resets Watch playback speed')
        assert.equal(localSpeed.afterReset.value, '1', 'Watch reset updates the selector')
        await run("[...document.querySelectorAll('.toast-x')].forEach((button) => button.click())")
        await wait(300)
        const localDuration = await run("document.querySelector('#local-video').duration")
        assert.ok(localDuration >= 15 && localDuration < 18, 'downloaded player uses the full duration')
        const localRemaining = await run("document.querySelector('#local-remaining').textContent")
        assert.match(localRemaining, /\d+:\d+ remaining/, 'downloaded video has a remaining time')
        await run("document.querySelector('#local-video').currentTime = 10")
        await wait(1200)
        assert.ok(await run("document.querySelector('#local-video').currentTime >= 10"), 'downloaded video seeks')
        assert.notEqual(await run("document.querySelector('#local-remaining').textContent"), localRemaining)
        await run("document.querySelector('[data-action=back-library]').click()")
        let continueCard = null
        for (let attempt = 0; attempt < 50 && !continueCard; attempt++) {
          await wait(200)
          continueCard = await run(`(() => {
            const card = document.querySelector('.continue-card')
            if (!card) return null
            return { text: card.textContent, progress: card.querySelector('.continue-progress span')?.style.width || '' }
          })()`)
        }
        assert.ok(continueCard, 'Continue watching row appears after playback')
        assert.match(continueCard.text, /left/)
        assert.ok(parseInt(continueCard.progress, 10) >= 50, 'Continue watching shows playback progress')
        await run("document.querySelector('.continue-card [data-action=play-local]:not([data-restart])').click()")
        let resumedLocal = 0
        for (let attempt = 0; attempt < 100 && resumedLocal < 8; attempt++) {
          await wait(200)
          resumedLocal = await run("document.querySelector('#local-video').currentTime")
        }
        assert.ok(resumedLocal >= 8, 'Library playback resumes from the saved position')
        await run("document.querySelector('[data-action=back-library]').click()")
        let restartCard = false
        for (let attempt = 0; attempt < 50 && !restartCard; attempt++) {
          await wait(200)
          restartCard = await run("Boolean(document.querySelector('.continue-card [data-action=play-local][data-restart=\"1\"]'))")
        }
        assert.ok(restartCard, 'Continue watching offers Start over')
        await run("document.querySelector('.continue-card [data-action=play-local][data-restart=\"1\"]').click()")
        let restartedLocal = 99
        for (let attempt = 0; attempt < 100; attempt++) {
          await wait(200)
          const time = await run("document.querySelector('#local-video').currentTime")
          if (time > 0.5) {
            restartedLocal = time
            break
          }
        }
        assert.ok(restartedLocal < 5, 'Start over restarts from the beginning')
        await run("document.querySelector('#local-video').currentTime = 15.5")
        let nextUp = null
        for (let attempt = 0; attempt < 100 && !nextUp; attempt++) {
          await wait(200)
          nextUp = await run(`(() => {
            const overlay = document.querySelector('#local-next-up')
            if (!overlay || overlay.classList.contains('hidden')) return null
            return { text: overlay.textContent, title: overlay.querySelector('.next-up-title')?.textContent || '' }
          })()`)
        }
        assert.ok(nextUp, 'ended episode offers the next episode')
        assert.match(nextUp.text, /Up next/)
        assert.equal(nextUp.title, 'Episode two')
        await run("document.querySelector('#local-next-up [data-action=cancel-next]').click()")
        await wait(200)
        assert.equal(await run("document.querySelector('#local-next-up').classList.contains('hidden')"), true, 'Cancel hides the next-up overlay')
        assert.equal(await run("document.querySelector('#watch-next-button').classList.contains('hidden')"), false, 'Next episode button is available')
        await run("(() => { const select = document.querySelector('#local-speed-select'); select.value = '1.25'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
        await run("document.querySelector('#watch-next-button').click()")
        let episodeTwo = false
        for (let attempt = 0; attempt < 100 && !episodeTwo; attempt++) {
          await wait(200)
          episodeTwo = await run("document.querySelector('#watch-title').textContent === 'Episode two' && document.querySelector('#local-video').currentTime > 0.5")
        }
        assert.ok(episodeTwo, 'Next episode button plays the next episode')
        assert.equal(await run("document.querySelector('#local-video').playbackRate"), 1.25, 'next episode keeps the selected speed')
        await run("document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }))")
        await run("[...document.querySelectorAll('.toast-x')].forEach((button) => button.click())")
        await wait(300)
        await run("document.querySelector('#local-video').currentTime = 15.5")
        let nextUpTwo = null
        for (let attempt = 0; attempt < 100 && !nextUpTwo; attempt++) {
          await wait(200)
          nextUpTwo = await run(`(() => {
            const overlay = document.querySelector('#local-next-up')
            if (!overlay || overlay.classList.contains('hidden')) return null
            return { text: overlay.textContent, title: overlay.querySelector('.next-up-title')?.textContent || '' }
          })()`)
        }
        assert.ok(nextUpTwo, 'second episode offers the next episode')
        assert.equal(nextUpTwo.title, 'Episode three')
        let episodeThree = false
        for (let attempt = 0; attempt < 120 && !episodeThree; attempt++) {
          await wait(200)
          episodeThree = await run("document.querySelector('#watch-title').textContent === 'Episode three' && document.querySelector('#local-video').currentTime > 0.5")
        }
        assert.ok(episodeThree, 'next episode autoplays after the countdown')
        await run("document.querySelector('[data-action=back-library]').click()")
        await wait(500)
        const gridTitles = () => run("[...document.querySelectorAll('#library-body .library-grid .library-title')].map((node) => node.textContent)")
        assert.deepEqual(await gridTitles(), ['Zeta Movie', 'Alpha Movie', 'Test Series', 'Local Movie'], 'Library defaults to recently added')
        await run("document.querySelector('[data-action=library-filter][data-filter=movie]').click()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Zeta Movie', 'Alpha Movie', 'Local Movie'], 'Movies filter hides series')
        await run("document.querySelector('[data-action=library-filter][data-filter=series]').click()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Test Series'], 'Series filter hides movies')
        await run("document.querySelector('[data-action=library-filter][data-filter=all]').click()")
        await wait(150)
        await run("(() => { const input = document.querySelector('#library-search'); input.value = 'alpha'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Alpha Movie'], 'Search matches movie titles')
        await run("(() => { const input = document.querySelector('#library-search'); input.value = 'episode two'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Test Series'], 'Search matches episode titles inside a series')
        await run("(() => { const input = document.querySelector('#library-search'); input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
        await wait(150)
        await run("(() => { const select = document.querySelector('#library-sort'); select.value = 'title'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Alpha Movie', 'Local Movie', 'Test Series', 'Zeta Movie'], 'Title sort orders alphabetically')
        await run("(() => { const select = document.querySelector('#library-sort'); select.value = 'size'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
        await wait(150)
        assert.equal((await gridTitles())[0], 'Test Series', 'Size sort puts the largest group first')
        await run("(() => { const select = document.querySelector('#library-sort'); select.value = 'recent'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Zeta Movie', 'Alpha Movie', 'Test Series', 'Local Movie'], 'Recent sort restores added order')
        await run("(() => { const input = document.querySelector('#library-search'); input.value = 'zzz'; input.dispatchEvent(new Event('input', { bubbles: true })) })()")
        await wait(150)
        assert.match(await run("document.querySelector('#library-body').textContent"), /No matches/, 'Empty search shows a no-matches state')
        await run("document.querySelector('[data-action=library-clear-filters]').click()")
        await wait(150)
        assert.deepEqual(await gridTitles(), ['Zeta Movie', 'Alpha Movie', 'Test Series', 'Local Movie'], 'Clear filters restores the Library')
        assert.equal(await run("document.querySelector('#library-search').value"), '', 'Clear filters empties the search box')
        if (!(await run("Boolean(document.querySelector('[data-action=\"show-in-folder\"][data-id=\"fixture:0\"]'))"))) {
          await run("document.querySelector('[data-action=toggle-series]').click()")
          await wait(150)
        }
        const showButtons = await run(`({
          movie: Boolean(document.querySelector('[data-action="show-in-folder"][data-id="movie:0"]')),
          local: Boolean(document.querySelector('[data-action="show-in-folder"][data-id="local:test"]')),
          series: Boolean(document.querySelector('[data-action="show-in-folder"][data-id="fixture:0"]'))
        })`)
        assert.deepEqual(showButtons, { movie: true, local: true, series: true }, 'Library items offer Show in folder')
        const beforeReveal = revealedPaths.length
        await run("document.querySelector('[data-action=\"show-in-folder\"][data-id=\"movie:0\"]').click()")
        await run("document.querySelector('[data-action=\"show-in-folder\"][data-id=\"local:test\"]').click()")
        await run("document.querySelector('[data-action=\"show-in-folder\"][data-id=\"fixture:0\"]').click()")
        let revealed = []
        for (let attempt = 0; attempt < 50 && revealed.length < beforeReveal + 3; attempt++) {
          await wait(100)
          revealed = revealedPaths.slice(beforeReveal)
        }
        assert.ok(revealed.includes(path.join(temp, 'downloads', 'movie.mkv')), 'Show in folder reveals a downloaded Library file')
        assert.ok(revealed.some((value) => value === localMoviePath || value === fs.realpathSync(localMoviePath)), 'Show in folder reveals a local Library file')
        assert.ok(revealed.includes(path.join(temp, 'downloads', 'fixture.mkv')), 'Show in folder reveals a series episode file')
        await run("document.querySelector('[data-action=play-local][data-id=\"local:test\"]').click()")
        let localMovie = false
        for (let attempt = 0; attempt < 100 && !localMovie; attempt++) {
          await wait(200)
          localMovie = await run("document.querySelector('#watch-title').textContent === 'Local Movie' && document.querySelector('#local-video').currentTime > 0.5")
        }
        assert.ok(localMovie, 'local video plays in the Watch player')
        let localSubtitle = ''
        for (let attempt = 0; attempt < 100 && !localSubtitle.startsWith('sidecar:'); attempt++) {
          await wait(200)
          localSubtitle = await run("document.querySelector('#local-subtitle-select').value")
        }
        assert.equal(localSubtitle, 'sidecar:Local Movie.en.srt', 'sidecar subtitle next to the local video is selected')
        const localAudio = await run(`(() => {
          const group = document.querySelector('#local-audio-group')
          const select = document.querySelector('#local-audio-select')
          return { hidden: group.classList.contains('hidden'), options: [...select.options].map((option) => option.value), value: select.value }
        })()`)
        assert.equal(localAudio.hidden, false, 'Watch shows the audio selector for multiple tracks')
        assert.deepEqual(localAudio.options, ['0', '1'], 'Watch lists both audio tracks')
        assert.equal(localAudio.value, '0', 'Watch starts on the default audio track')
        await run("(() => { const select = document.querySelector('#local-audio-select'); select.value = '1'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
        let localAudioPlaying = false
        for (let attempt = 0; attempt < 100 && !localAudioPlaying; attempt++) {
          await wait(200)
          localAudioPlaying = await run("document.querySelector('#local-video').currentSrc.startsWith('blob:') && document.querySelector('#local-video').currentTime > 0.5 && !document.querySelector('#local-video').paused")
        }
        assert.ok(localAudioPlaying, 'Watch playback continues after switching audio')
        const localAudioInfo = await run("window.streami.getLibraryMediaInfo('local:test', { audioIndex: 1 })")
        assert.equal(localAudioInfo.ok, true)
        assert.equal(localAudioInfo.data.audioIndex, 1)
        assert.equal(localAudioInfo.data.transcode, true)
        assert.equal(await run("document.querySelector('#local-audio-select').value"), '1', 'Watch audio selector stays on the selected track')
        await run("document.querySelector('#local-pip-button').click()")
        let localPip = false
        for (let attempt = 0; attempt < 50 && !localPip; attempt++) {
          await wait(100)
          localPip = await run("document.pictureInPictureElement === document.querySelector('#local-video')")
        }
        assert.ok(localPip, 'Watch player enters Picture-in-Picture')
        const localPipState = await run("({ pressed: document.querySelector('#local-pip-button').getAttribute('aria-pressed'), active: document.querySelector('#local-pip-button').classList.contains('is-active'), label: document.querySelector('#local-pip-label').textContent })")
        assert.equal(localPipState.pressed, 'true')
        assert.equal(localPipState.active, true)
        assert.equal(localPipState.label, 'Exit picture in picture')
        await run("document.querySelector('[data-action=back-library]').click()")
        await wait(300)
        const pipWhileBrowsing = await run("({ pip: document.pictureInPictureElement === document.querySelector('#local-video'), playing: !document.querySelector('#local-video').paused, library: !document.querySelector('#view-library').classList.contains('hidden') })")
        assert.equal(pipWhileBrowsing.pip, true, 'Picture-in-Picture stays active while browsing the Library')
        assert.equal(pipWhileBrowsing.playing, true, 'Picture-in-Picture keeps playing while browsing')
        assert.equal(pipWhileBrowsing.library, true, 'Library view is visible while Picture-in-Picture plays')
        await run("document.querySelector('[data-action=play-local][data-id=\"local:test\"]').click()")
        await wait(300)
        assert.equal(await run("document.querySelector('#view-watch').classList.contains('hidden')"), false, 'returning to the video shows the Watch view')
        assert.equal(await run("document.pictureInPictureElement === document.querySelector('#local-video')"), true, 'returning to the video keeps Picture-in-Picture active')
        await run("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true }))")
        let localPipExited = false
        for (let attempt = 0; attempt < 50 && !localPipExited; attempt++) {
          await wait(100)
          localPipExited = await run("document.pictureInPictureElement === null")
        }
        assert.ok(localPipExited, 'P exits Picture-in-Picture')
        assert.equal(await run("document.querySelector('#local-pip-button').getAttribute('aria-pressed')"), 'false')
        assert.equal(await run("document.querySelector('#local-pip-label').textContent"), 'Picture in picture')
        const discoverRequests = []
        const subtitleRequests = []
        await session.defaultSession.protocol.handle('https', async (request) => {
          const url = request.url
          if (url.startsWith('https://graphql.anilist.co')) {
            const body = JSON.parse(await request.text())
            discoverRequests.push({ kind: 'anime', variables: body.variables })
            const page = body.variables?.page || 1
            return new Response(JSON.stringify({
              data: {
                Page: {
                  pageInfo: { hasNextPage: page === 1 },
                  media: [{
                    id: page === 1 ? 21 : 22,
                    title: { romaji: page === 1 ? 'Anime One' : 'Anime Two', english: page === 1 ? 'Anime One' : 'Anime Two' },
                    startDate: { year: 1999 },
                    coverImage: { large: 'https://s4.anilist.co/x.jpg' },
                    averageScore: 88,
                    episodes: 3,
                    format: 'TV'
                  }]
                }
              }
            }), { headers: { 'content-type': 'application/json' } })
          }
          if (url.startsWith('https://v3-cinemeta.strem.io/catalog/movie/top/search=')) {
            subtitleRequests.push({ kind: 'search', url })
            return new Response(JSON.stringify({
              metas: [{ imdb_id: 'tt1234567', name: 'Local Movie', type: 'movie', releaseInfo: '2020' }]
            }), { headers: { 'content-type': 'application/json' } })
          }
          if (url === 'https://opensubtitles-v3.strem.io/subtitles/movie/tt1234567.json') {
            subtitleRequests.push({ kind: 'online', url })
            return new Response(JSON.stringify({
              subtitles: [{ url: 'https://subs5.strem.io/online.srt', lang: 'eng', subtitleFileName: 'Local.Movie.en.srt' }]
            }), { headers: { 'content-type': 'application/json' } })
          }
          if (url === 'https://subs5.strem.io/online.srt') {
            subtitleRequests.push({ kind: 'file', url })
            return new Response('1\n00:00:01,000 --> 00:00:02,000\nOnline subtitle\n', { headers: { 'content-type': 'text/plain' } })
          }
          if (url === 'https://v3-cinemeta.strem.io/meta/movie/tt0000001.json') {
            discoverRequests.push({ kind: 'meta', url })
            return new Response(JSON.stringify({
              meta: {
                id: 'tt0000001',
                type: 'movie',
                name: 'Movie 1',
                releaseInfo: '2020',
                description: 'A test movie for torrent filters.',
                genres: ['Action'],
                videos: []
              }
            }), { headers: { 'content-type': 'application/json' } })
          }
          if (url === 'https://torrentio.strem.fun/stream/movie/tt0000001.json') {
            discoverRequests.push({ kind: 'streams', url })
            const streams = [
              { infoHash: '1111111111111111111111111111111111111111', fileIdx: 0, name: 'Movie.2020.2160p.YTS', title: 'Movie.2020.2160p.YTS\n👤 100 💾 10 GB ⚙️ YTS' },
              { infoHash: '2222222222222222222222222222222222222222', fileIdx: 0, name: 'Movie.2020.1080p.YTS', title: 'Movie.2020.1080p.YTS\n👤 50 💾 5 GB ⚙️ YTS' },
              { infoHash: '3333333333333333333333333333333333333333', fileIdx: 0, name: 'Movie.2020.1080p.EZTV', title: 'Movie.2020.1080p.EZTV\n👤 5 💾 4 GB ⚙️ EZTV' },
              { infoHash: '4444444444444444444444444444444444444444', fileIdx: 0, name: 'Movie.2020.720p.EZTV', title: 'Movie.2020.720p.EZTV\n👤 0 💾 2 GB ⚙️ EZTV' },
              { infoHash: '5555555555555555555555555555555555555555', fileIdx: 0, name: 'Movie.2020.SD.RARBG', title: 'Movie.2020.SD.RARBG\n👤 20 💾 700 MB ⚙️ RARBG' },
              { infoHash: '6666666666666666666666666666666666666666', fileIdx: 0, name: 'Movie.2020.Other', title: 'Movie.2020.Other\n👤 2 💾 1 GB' }
            ]
            return new Response(JSON.stringify({ streams }), { headers: { 'content-type': 'application/json' } })
          }
          if (url.startsWith('https://v3-cinemeta.strem.io/catalog/movie/top')) {
            discoverRequests.push({ kind: 'catalog', url })
            const page2 = url.includes('skip=50')
            const metas = page2
              ? [{ imdb_id: 'tt0000051', name: 'Movie 51', type: 'movie', releaseInfo: '2021' }]
              : Array.from({ length: 50 }, (_, index) => ({
                  imdb_id: `tt${String(index + 1).padStart(7, '0')}`,
                  name: `Movie ${index + 1}`,
                  type: 'movie',
                  releaseInfo: '2020'
                }))
            return new Response(JSON.stringify({ metas, hasMore: !page2 }), { headers: { 'content-type': 'application/json' } })
          }
          return new Response('', { status: 404 })
        })
        try {
          await run("localStorage.setItem('streami-subtitle-language', 'en')")
          await run("document.querySelector('[data-action=back-library]').click()")
          await wait(300)
          await run("document.querySelector('[data-action=play-local][data-id=\"local:test\"]').click()")
          let localSidecar = ''
          for (let attempt = 0; attempt < 100 && localSidecar !== 'sidecar:Local Movie.en.srt'; attempt++) {
            await wait(100)
            localSidecar = await run("document.querySelector('#local-subtitle-select').value")
          }
          assert.equal(localSidecar, 'sidecar:Local Movie.en.srt', 'preferred local sidecar is selected')
          await wait(500)
          assert.equal(subtitleRequests.length, 0, 'online subtitle search is skipped when a local match exists')
          const localSubtitleOptions = await run("[...document.querySelectorAll('#local-subtitle-select option')].map((option) => option.value)")
          assert.ok(!localSubtitleOptions.some((value) => value.startsWith('online:')), 'no online subtitle options load when a local match exists')
          await run("localStorage.setItem('streami-subtitle-language', 'fr')")
          await run("document.querySelector('[data-action=back-library]').click()")
          await wait(300)
          await run("document.querySelector('[data-action=play-local][data-id=\"local:test\"]').click()")
          let onlineSelected = ''
          for (let attempt = 0; attempt < 100 && !onlineSelected.startsWith('online:'); attempt++) {
            await wait(100)
            onlineSelected = await run("document.querySelector('#local-subtitle-select').value")
          }
          assert.match(onlineSelected, /^online:/, 'online subtitle search still runs when no local match exists')
          assert.ok(subtitleRequests.some((entry) => entry.kind === 'online'), 'online subtitle service is queried without a local match')
          await run("localStorage.setItem('streami-subtitle-language', 'en')")
          const sidecarBackup = `${localSidecarPath}.bak`
          fs.renameSync(localSidecarPath, sidecarBackup)
          try {
            const beforeEmbeddedRequests = subtitleRequests.length
            await run("document.querySelector('[data-action=back-library]').click()")
            await wait(300)
            await run("document.querySelector('[data-action=play-local][data-id=\"local:test\"]').click()")
            let embeddedSelected = ''
            for (let attempt = 0; attempt < 100 && !embeddedSelected.startsWith('embedded:'); attempt++) {
              await wait(100)
              embeddedSelected = await run("document.querySelector('#local-subtitle-select').value")
            }
            assert.match(embeddedSelected, /^embedded:/, 'preferred-language embedded subtitle is selected')
            await wait(500)
            assert.equal(subtitleRequests.length, beforeEmbeddedRequests, 'online subtitle search is skipped for an embedded local match')
            const embeddedOptions = await run("[...document.querySelectorAll('#local-subtitle-select option')].map((option) => option.value)")
            assert.ok(!embeddedOptions.some((value) => value.startsWith('online:')), 'no online subtitle options load for an embedded local match')
          } finally {
            fs.renameSync(sidecarBackup, localSidecarPath)
          }
          await run("document.querySelector('[data-action=nav-discover]').click()")
          await wait(300)
          await run("document.querySelector('[data-action=discover-media][data-media=anime]').click()")
          let animeCards = []
          for (let attempt = 0; attempt < 50 && animeCards.length === 0; attempt++) {
            await wait(100)
            animeCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.deepEqual(animeCards, ['Anime One'], 'Anime tab loads a page of anime')
          const animeGenres = await run("[...document.querySelectorAll('#discover-genres .genre-tab')].map((node) => node.textContent)")
          assert.ok(animeGenres.includes('Slice of Life') && animeGenres.includes('Action'), 'Anime tab shows anime genre filters')
          assert.equal(await run("document.querySelector('#discover-more').textContent.trim()"), 'Load more', 'Anime tab offers Load more')
          await run("document.querySelector('[data-action=discover-genre][data-genre=\"Slice of Life\"]').click()")
          let animeGenreRequest = null
          let animeGenreReady = false
          for (let attempt = 0; attempt < 50 && !(animeGenreRequest && animeGenreReady); attempt++) {
            await wait(100)
            animeGenreRequest = discoverRequests.find((entry) => entry.kind === 'anime' && entry.variables.genre === 'Slice of Life' && entry.variables.page === 1) || null
            animeGenreReady = await run("Boolean(document.querySelector('[data-action=discover-load-more]:not([disabled])'))")
          }
          assert.ok(animeGenreRequest, 'Anime genre filter is sent to AniList')
          assert.ok(animeGenreReady, 'Anime genre filter finishes loading')
          assert.equal(await run("document.querySelector('#discover-genres .genre-tab.is-active')?.textContent || ''"), 'Slice of Life', 'Anime genre filter becomes active')
          await run("document.querySelector('[data-action=discover-load-more]').click()")
          let animeMoreCards = []
          for (let attempt = 0; attempt < 50 && animeMoreCards.length < 2; attempt++) {
            await wait(100)
            animeMoreCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.deepEqual(animeMoreCards, ['Anime One', 'Anime Two'], 'Anime Load more appends the next page')
          assert.equal(await run("document.querySelector('#discover-more').textContent.trim()"), '', 'Anime Load more hides on the last page')
          const animePageRequest = discoverRequests.filter((entry) => entry.kind === 'anime').at(-1)
          assert.equal(animePageRequest.variables.page, 2, 'Anime Load more requests page 2')
          assert.equal(animePageRequest.variables.genre, 'Slice of Life', 'Anime Load more keeps the genre filter')
          await run("document.querySelector('[data-action=discover-media][data-media=movie]').click()")
          let movieCards = []
          for (let attempt = 0; attempt < 50 && movieCards.length === 0; attempt++) {
            await wait(100)
            movieCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.equal(movieCards.length, 50, 'Movie catalog loads the first page')
          assert.equal(movieCards[0], 'Movie 1', 'Movie catalog starts with the first item')
          assert.equal(await run("document.querySelector('#discover-more').textContent.trim()"), 'Load more', 'Movie catalog offers Load more')
          await run("document.querySelector('[data-action=discover-load-more]').click()")
          let movieMoreCards = []
          for (let attempt = 0; attempt < 50 && movieMoreCards.length < 51; attempt++) {
            await wait(100)
            movieMoreCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.equal(movieMoreCards.length, 51, 'Movie Load more appends the next page')
          assert.equal(movieMoreCards.at(-1), 'Movie 51', 'Movie Load more shows the next page item')
          assert.equal(await run("document.querySelector('#discover-more').textContent.trim()"), '', 'Movie Load more hides on the last page')
          const catalogRequests = discoverRequests.filter((entry) => entry.kind === 'catalog')
          assert.match(catalogRequests.at(-1).url, /\/catalog\/movie\/top\/skip=50\.json$/, 'Movie Load more requests skip=50')
          await run("document.querySelector('[data-action=discover-open][data-id=\"tt0000001\"]').click()")
          let torrentOptions = []
          for (let attempt = 0; attempt < 50 && torrentOptions.length === 0; attempt++) {
            await wait(100)
            torrentOptions = await run("[...document.querySelectorAll('.torrent-option')].map((node) => ({ quality: node.dataset.quality, provider: node.dataset.provider, index: node.querySelector('[data-action=load-torrent]')?.dataset.index || '' }))")
          }
          assert.equal(torrentOptions.length, 6, 'Torrent options load for the movie')
          assert.deepEqual(torrentOptions.map((option) => option.quality), ['4K', '1080p', 'SD', '1080p', 'Other', '720p'], 'Torrent options are sorted by seeders')
          const qualityTabs = await run("[...document.querySelectorAll('.torrent-quality-tabs .catalog-tab')].map((node) => node.textContent)")
          assert.deepEqual(qualityTabs, ['All', '4K', '1080p', '720p', 'SD', 'Other'], 'Quality filter tabs are shown')
          const providerOptions = await run("[...document.querySelectorAll('#stream-provider-filter option')].map((node) => ({ value: node.value, label: node.textContent }))")
          assert.deepEqual(providerOptions, [
            { value: '', label: 'All providers' },
            { value: 'EZTV', label: 'EZTV' },
            { value: 'RARBG', label: 'RARBG' },
            { value: 'YTS', label: 'YTS' },
            { value: '__none__', label: 'No provider' }
          ], 'Provider filter lists providers and No provider')
          const seederOptions = await run("[...document.querySelectorAll('#stream-seeders-filter option')].map((node) => node.textContent)")
          assert.deepEqual(seederOptions, ['Any', '1+', '5+', '10+', '25+', '50+'], 'Minimum seeder filter options are shown')
          assert.equal(await run("document.querySelector('.torrent-options .section-meta').textContent"), '6 found', 'Torrent count starts at all options')
          await run("document.querySelector('[data-action=discover-stream-quality][data-quality=\"1080p\"]').click()")
          let filteredOptions = []
          for (let attempt = 0; attempt < 50 && filteredOptions.length !== 2; attempt++) {
            await wait(100)
            filteredOptions = await run("[...document.querySelectorAll('.torrent-option')].map((node) => ({ quality: node.dataset.quality, provider: node.dataset.provider, index: node.querySelector('[data-action=load-torrent]')?.dataset.index || '' }))")
          }
          assert.deepEqual(filteredOptions.map((option) => option.provider), ['YTS', 'EZTV'], 'Quality filter keeps matching options')
          assert.equal(await run("document.querySelector('.torrent-options .section-meta').textContent"), '2 of 6', 'Filtered count shows matching and total options')
          await run("(() => { const select = document.querySelector('#stream-provider-filter'); select.value = 'EZTV'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
          let providerFiltered = []
          for (let attempt = 0; attempt < 50 && providerFiltered.length !== 1; attempt++) {
            await wait(100)
            providerFiltered = await run("[...document.querySelectorAll('.torrent-option')].map((node) => ({ provider: node.dataset.provider, index: node.querySelector('[data-action=load-torrent]')?.dataset.index || '' }))")
          }
          assert.equal(providerFiltered[0].provider, 'EZTV', 'Provider filter keeps matching options')
          assert.equal(providerFiltered[0].index, '3', 'Filtered option keeps its original stream index')
          await run("(() => { const select = document.querySelector('#stream-seeders-filter'); select.value = '10'; select.dispatchEvent(new Event('change', { bubbles: true })) })()")
          let noMatch = false
          for (let attempt = 0; attempt < 50 && !noMatch; attempt++) {
            await wait(100)
            noMatch = await run("document.querySelector('.torrent-options .catalog-note')?.textContent.includes('No torrents match these filters.') || false")
          }
          assert.ok(noMatch, 'Filters with no matches show an empty state')
          assert.equal(await run("document.querySelector('.torrent-options .section-meta').textContent"), '0 of 6', 'Empty filtered count shows zero of total')
          await run("document.querySelector('[data-action=discover-clear-stream-filters]').click()")
          let clearedOptions = []
          for (let attempt = 0; attempt < 50 && clearedOptions.length !== 6; attempt++) {
            await wait(100)
            clearedOptions = await run("[...document.querySelectorAll('.torrent-option')].map((node) => node.dataset.quality)")
          }
          assert.equal(clearedOptions.length, 6, 'Clear filters restores all torrent options')
          assert.equal(await run("document.querySelector('#stream-provider-filter').value"), '', 'Clear filters resets provider')
          assert.equal(await run("document.querySelector('#stream-seeders-filter').value"), '0', 'Clear filters resets minimum seeders')
          assert.equal(await run("document.querySelector('.torrent-quality-tabs .catalog-tab.is-active')?.textContent || ''"), 'All', 'Clear filters resets quality')
          await run("document.querySelector('[data-action=discover-stream-quality][data-quality=\"4K\"]').click()")
          let fourKOptions = []
          for (let attempt = 0; attempt < 50 && fourKOptions.length !== 1; attempt++) {
            await wait(100)
            fourKOptions = await run("[...document.querySelectorAll('.torrent-option')].map((node) => ({ quality: node.dataset.quality, index: node.querySelector('[data-action=load-torrent]')?.dataset.index || '' }))")
          }
          assert.equal(fourKOptions[0].quality, '4K', 'Quality filter can select 4K')
          assert.equal(fourKOptions[0].index, '0', '4K option keeps its original stream index')
          await run("document.querySelector('[data-action=discover-toggle-watchlist]').click()")
          let watchlistLabel = ''
          for (let attempt = 0; attempt < 50 && watchlistLabel !== 'In Watchlist'; attempt++) {
            await wait(100)
            watchlistLabel = await run("document.querySelector('[data-action=discover-toggle-watchlist]')?.textContent.trim() || ''")
          }
          assert.equal(watchlistLabel, 'In Watchlist', 'Watchlist toggle updates the detail button')
          await run("document.querySelector('[data-action=discover-toggle-favorite]').click()")
          let favoriteLabel = ''
          for (let attempt = 0; attempt < 50 && favoriteLabel !== 'Favorited'; attempt++) {
            await wait(100)
            favoriteLabel = await run("document.querySelector('[data-action=discover-toggle-favorite]')?.textContent.trim() || ''")
          }
          assert.equal(favoriteLabel, 'Favorited', 'Favorite toggle updates the detail button')
          const savedState = await run("window.streami.getState()")
          const savedMovie = savedState.data.savedTitles.find((entry) => entry.id === 'tt0000001')
          assert.equal(savedMovie?.watchlist, true, 'watchlist state is persisted')
          assert.equal(savedMovie?.favorite, true, 'favorite state is persisted')
          assert.equal(await run("document.querySelector('#discover-saved [data-saved=watchlist] .saved-count').textContent"), '1', 'Watchlist tab count updates')
          assert.equal(await run("document.querySelector('#discover-saved [data-saved=favorites] .saved-count').textContent"), '1', 'Favorites tab count updates')
          await run("document.querySelector('[data-action=discover-back]').click()")
          await wait(300)
          assert.equal(await run("document.querySelectorAll('#discover-grid .poster-card').length"), 51, 'Back returns to the movie grid')
          await run("document.querySelector('[data-action=discover-saved][data-saved=watchlist]').click()")
          let savedCards = []
          for (let attempt = 0; attempt < 50 && savedCards.length !== 1; attempt++) {
            await wait(100)
            savedCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.deepEqual(savedCards, ['Movie 1'], 'Watchlist shows saved titles')
          assert.equal(await run("document.querySelector('#discover-saved [data-saved=watchlist]').classList.contains('is-active')"), true, 'Watchlist tab is active')
          assert.equal(await run("document.querySelector('#discover-media [data-media=movie]').classList.contains('is-active')"), false, 'Media tabs are inactive in a saved list')
          await run("document.querySelector('[data-action=discover-saved][data-saved=favorites]').click()")
          let favoriteCards = []
          for (let attempt = 0; attempt < 50 && favoriteCards.length !== 1; attempt++) {
            await wait(100)
            favoriteCards = await run("[...document.querySelectorAll('#discover-grid .poster-name')].map((node) => node.textContent)")
          }
          assert.deepEqual(favoriteCards, ['Movie 1'], 'Favorites shows saved titles')
          await run("document.querySelector('#discover-grid .poster-card').click()")
          let savedDetailLabel = ''
          for (let attempt = 0; attempt < 50 && savedDetailLabel !== 'In Watchlist'; attempt++) {
            await wait(100)
            savedDetailLabel = await run("document.querySelector('[data-action=discover-toggle-watchlist]')?.textContent.trim() || ''")
          }
          assert.equal(savedDetailLabel, 'In Watchlist', 'Opening a saved title restores its watchlist state')
          assert.equal(await run("document.querySelector('[data-action=discover-toggle-favorite]')?.textContent.trim() || ''"), 'Favorited', 'Opening a saved title restores its favorite state')
          await run("document.querySelector('[data-action=discover-toggle-watchlist]').click()")
          let removedWatchlist = ''
          for (let attempt = 0; attempt < 50 && removedWatchlist !== 'Add to Watchlist'; attempt++) {
            await wait(100)
            removedWatchlist = await run("document.querySelector('[data-action=discover-toggle-watchlist]')?.textContent.trim() || ''")
          }
          assert.equal(removedWatchlist, 'Add to Watchlist', 'Watchlist toggle can remove a saved title')
          await run("document.querySelector('[data-action=discover-toggle-favorite]').click()")
          let removedFavorite = ''
          for (let attempt = 0; attempt < 50 && removedFavorite !== 'Favorite'; attempt++) {
            await wait(100)
            removedFavorite = await run("document.querySelector('[data-action=discover-toggle-favorite]')?.textContent.trim() || ''")
          }
          assert.equal(removedFavorite, 'Favorite', 'Favorite toggle can remove a saved title')
          await run("document.querySelector('[data-action=discover-back]').click()")
          let emptyFavorites = false
          for (let attempt = 0; attempt < 50 && !emptyFavorites; attempt++) {
            await wait(100)
            emptyFavorites = await run("document.querySelector('#discover-status')?.textContent.includes('Your Favorites is empty.') || false")
          }
          assert.ok(emptyFavorites, 'Removing the last favorite shows the empty state')
          await run("document.querySelector('[data-action=discover-saved][data-saved=watchlist]').click()")
          let emptyWatchlist = false
          for (let attempt = 0; attempt < 50 && !emptyWatchlist; attempt++) {
            await wait(100)
            emptyWatchlist = await run("document.querySelector('#discover-status')?.textContent.includes('Your Watchlist is empty.') || false")
          }
          assert.ok(emptyWatchlist, 'Removing the last watchlist item shows the empty state')
          assert.equal(await run("document.querySelectorAll('#discover-grid .poster-card').length"), 0, 'Empty saved list has no cards')
        } finally {
          await session.defaultSession.protocol.unhandle('https')
        }
        const addedQueue = await run(`(async () => {
          const results = []
          for (const fixture of ${JSON.stringify(queueFixtures)}) {
            const bytes = Uint8Array.from(atob(fixture.base64), (char) => char.charCodeAt(0))
            results.push(await window.streami.addTorrentFileBuffer(bytes.buffer))
          }
          return results
        })()`)
        assert.ok(addedQueue.every((result) => result.ok), 'queue test torrents are added')
        let queueReady = false
        for (let attempt = 0; attempt < 100 && !queueReady; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          queueReady = queueFixtures.every((fixture) => state.data.torrents.some((torrent) => torrent.infoHash === fixture.hash && torrent.ready))
        }
        assert.ok(queueReady, 'queue test torrents are ready')
        const queueSettings = await run("window.streami.setAppSettings({ maxActiveDownloads: 1 })")
        assert.equal(queueSettings.ok, true)
        for (const fixture of queueFixtures) {
          const result = await run(`window.streami.downloadFiles(${JSON.stringify(fixture.hash)}, [0])`)
          assert.equal(result.ok, true)
        }
        let queueState = null
        for (let attempt = 0; attempt < 100 && !queueState; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          const downloads = queueFixtures.map((fixture) => state.data.torrents.find((torrent) => torrent.infoHash === fixture.hash)?.download)
          if (downloads[0]?.status === 'downloading' && downloads[1]?.status === 'queued' && downloads[2]?.status === 'queued') {
            queueState = downloads
          }
        }
        assert.ok(queueState, 'download queue holds the extra downloads')
        await run("document.querySelector('[data-action=nav-library]').click()")
        await wait(300)
        const queueCard = (hash) => run(`(() => {
          const card = document.querySelector('.dl-card[data-hash="${hash}"]')
          if (!card) return null
          return {
            status: card.querySelector('.status-pill')?.textContent.trim() || '',
            stats: card.querySelector('.dl-card-stats')?.textContent.trim() || '',
            actions: [...card.querySelectorAll('[data-action]')].map((button) => ({ action: button.dataset.action, direction: button.dataset.direction || '', disabled: button.disabled }))
          }
        })()`)
        const [queueHashA, queueHashB, queueHashC] = queueFixtures.map((fixture) => fixture.hash)
        const initialQueueA = await queueCard(queueHashA)
        const initialQueueB = await queueCard(queueHashB)
        const initialQueueC = await queueCard(queueHashC)
        assert.equal(initialQueueA.status, 'Downloading')
        assert.equal(initialQueueB.status, 'Queued')
        assert.match(initialQueueB.stats, /#1 of 2/)
        assert.equal(initialQueueC.status, 'Queued')
        assert.match(initialQueueC.stats, /#2 of 2/)
        assert.ok(initialQueueB.actions.some((action) => action.action === 'pause-download'), 'queued download offers Pause')
        assert.ok(initialQueueB.actions.some((action) => action.action === 'move-download' && action.direction === 'up' && action.disabled), 'top queued download cannot move up')
        assert.ok(initialQueueC.actions.some((action) => action.action === 'move-download' && action.direction === 'down' && action.disabled), 'bottom queued download cannot move down')
        await run(`document.querySelector('.dl-card[data-hash="${queueHashC}"] [data-action="move-download"][data-direction="up"]').click()`)
        let movedQueueB = null
        let movedQueueC = null
        for (let attempt = 0; attempt < 50 && !(movedQueueB?.stats.includes('#2 of 2') && movedQueueC?.stats.includes('#1 of 2')); attempt++) {
          await wait(100)
          movedQueueB = await queueCard(queueHashB)
          movedQueueC = await queueCard(queueHashC)
        }
        assert.match(movedQueueC.stats, /#1 of 2/, 'Move up promotes a queued download')
        assert.match(movedQueueB.stats, /#2 of 2/, 'Move up demotes the other queued download')
        await run(`document.querySelector('.dl-card[data-hash="${queueHashC}"] [data-action="pause-download"]').click()`)
        let pausedQueueC = null
        let queuedQueueB = null
        for (let attempt = 0; attempt < 50 && !(pausedQueueC?.status === 'Paused' && queuedQueueB?.stats.includes('#1 of 1')); attempt++) {
          await wait(100)
          pausedQueueC = await queueCard(queueHashC)
          queuedQueueB = await queueCard(queueHashB)
        }
        assert.equal(pausedQueueC.status, 'Paused', 'a queued download can be paused')
        assert.match(queuedQueueB.stats, /#1 of 1/, 'pausing a queued download removes it from the queue')
        await run(`document.querySelector('.dl-card[data-hash="${queueHashC}"] [data-action="resume-download"]').click()`)
        let resumedQueueC = null
        let resumedQueueB = null
        for (let attempt = 0; attempt < 50 && !(resumedQueueC?.status === 'Queued' && resumedQueueC?.stats.includes('#2 of 2') && resumedQueueB?.stats.includes('#1 of 2')); attempt++) {
          await wait(100)
          resumedQueueC = await queueCard(queueHashC)
          resumedQueueB = await queueCard(queueHashB)
        }
        assert.equal(resumedQueueC.status, 'Queued', 'resuming a paused queued download requeues it')
        assert.match(resumedQueueC.stats, /#2 of 2/, 'resumed download goes to the back of the queue')
        for (const fixture of queueFixtures) {
          await run(`window.streami.removeTorrent(${JSON.stringify(fixture.hash)})`)
        }
        let queueGone = false
        for (let attempt = 0; attempt < 50 && !queueGone; attempt++) {
          await wait(100)
          const state = await run('window.streami.getState()')
          queueGone = queueFixtures.every((fixture) => !state.data.torrents.some((torrent) => torrent.infoHash === fixture.hash))
        }
        assert.ok(queueGone, 'queue test torrents are removed')
        await run("window.streami.setAppSettings({ maxActiveDownloads: 2 })")
        console.log('Player check passed', { playback, fullscreen, localRemaining, resumedStream, resumedLocal, restartedLocal, nextUp: nextUp.title, autoPlayed: episodeThree, localSubtitle })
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
