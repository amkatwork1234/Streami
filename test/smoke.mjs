// Deterministic smoke test: local seeder + local tracker + TorrentService.
// No network access is needed. Run with: node test/smoke.mjs

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import WebTorrent from 'webtorrent'
import { Server as TrackerServer } from 'bittorrent-tracker'
import { TorrentService, parseRangeHeader } from '../src/main/torrent-service.js'
import { createCatalogService } from '../src/main/catalog.js'
import { createAnimeService } from '../src/main/anime.js'
import { collectMagnetUrls, extractMagnetUrl } from '../src/main/magnet-links.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ffmpeg = process.env.STREAMI_FFMPEG || path.join(
  root, 'vendor', 'ffmpeg', `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
)

function waitFor (predicate, { timeout = 30000, interval = 100, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const value = predicate()
      if (value) return resolve(value)
      if (Date.now() - started > timeout) return reject(new Error(`Timed out waiting for ${label}`))
      setTimeout(tick, interval)
    }
    tick()
  })
}

function destroyClient (client) {
  return new Promise((resolve) => client.destroy(resolve))
}

function assertRangeParsing () {
  assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { start: 0, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=900-', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=-100', 1000), { start: 900, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=-5000', 1000), { start: 0, end: 999 })
  assert.deepEqual(parseRangeHeader('bytes=0-1,5-6', 1000), null)
  assert.deepEqual(parseRangeHeader('items=0-1', 1000), null)
  assert.deepEqual(parseRangeHeader('bytes=garbage', 1000), null)
  assert.deepEqual(parseRangeHeader('bytes=1000-', 1000), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=500-100', 1000), { unsatisfiable: true })
  assert.deepEqual(parseRangeHeader('bytes=-0', 1000), { unsatisfiable: true })
  console.log('ok  range parsing')
}

async function main () {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'streami-test-'))
  const dataDir = path.join(tmpRoot, 'data')
  const downloadDir = path.join(tmpRoot, 'downloads')
  const samplePath = path.join(tmpRoot, 'sample.mp4')

  let service = null
  let seeder = null
  let tracker = null

  try {
    // 1. A small real video file to seed.
    const ff = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', samplePath
    ], { encoding: 'utf8' })
    assert.equal(ff.status, 0, `ffmpeg could not create the sample video: ${ff.stderr}`)

    const multiAudioPath = path.join(tmpRoot, 'multi-audio.mp4')
    const ffMulti = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=880:duration=2',
      '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '2', multiAudioPath
    ], { encoding: 'utf8' })
    assert.equal(ffMulti.status, 0, `ffmpeg could not create the multi-audio sample: ${ffMulti.stderr}`)

    // 2. A local HTTP tracker.
    tracker = new TrackerServer({ udp: false, ws: false, stats: false })
    await new Promise((resolve) => tracker.listen(0, '127.0.0.1', resolve))
    const trackerUrl = `http://127.0.0.1:${tracker.http.address().port}/announce`

    // 3. A local seeder that serves the sample file.
    seeder = new WebTorrent({
      dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false,
      tracker: { announce: [trackerUrl] }
    })
    const sample = fs.readFileSync(samplePath)
    const seeded = await new Promise((resolve, reject) => {
      const torrent = seeder.seed(sample, { name: 'sample.mp4', announce: [trackerUrl] }, resolve)
      torrent.on('error', reject)
    })
    const infoHash = String(seeded.infoHash).toLowerCase()
    const multiSeeded = await new Promise((resolve, reject) => {
      const torrent = seeder.seed(fs.readFileSync(multiAudioPath), { name: 'multi-audio.mp4', announce: [trackerUrl] }, resolve)
      torrent.on('error', reject)
    })
    const multiHash = String(multiSeeded.infoHash).toLowerCase()

    // 4. The service under test, with temp directories only.
    service = new TorrentService({ dataDir, downloadDir, appVersion: 'test' })
    await service.init()
    assert.equal(service.client.utp, false, 'uTP must stay disabled: TCP-only peers never connect with it on')

    // Retrying preserves the session and limits repeated tracker requests.
    let requests = 0
    const retrySession = {
      discoveryStartedAt: Date.now() - 120000,
      torrent: { numPeers: 0, discovery: { tracker: { update: () => { requests++ } } } }
    }
    service.sessions.set('retry-test', retrySession)
    try {
      assert.deepEqual(await service.retryPeers('retry-test'), { requested: true })
      assert.equal(requests, 1)
      await assert.rejects(() => service.retryPeers('retry-test'), /recently contacted/)
      retrySession.torrent.numPeers = 1
      assert.deepEqual(await service.retryPeers('retry-test'), { requested: false, reason: 'connected' })
      assert.equal(requests, 1)
    } finally {
      service.sessions.delete('retry-test')
    }
    console.log('ok  peer retry cooldown')

    // Read-ahead stays within the requested byte range and moves forward
    // as the player consumes data.
    const windows = []
    const chunk = Buffer.alloc(1024 * 1024)
    const fakeTorrent = { pieceLength: 256 * 1024, critical: (first, last) => windows.push([first, last]) }
    const fakeFile = {
      offset: 0, length: 7 * chunk.length, done: false,
      createReadStream: () => Readable.from(Array(5).fill(chunk))
    }
    const ahead = service._createTorrentStream(fakeTorrent, fakeFile, { start: chunk.length, end: 6 * chunk.length - 1 })
    await new Promise((resolve, reject) => { ahead.on('end', resolve); ahead.on('error', reject) })
    assert.deepEqual(windows[0], [4, 19])
    assert.deepEqual(windows.at(-1), [20, 23])
    console.log('ok  bounded stream read-ahead')

    // Unselected files should not scan their torrent pieces for progress.
    let progressReads = 0
    const snapshotFiles = [
      { name: 'one.mp4', length: 100, done: false, get downloaded () { progressReads++; return 25 } },
      { name: 'two.mp4', length: 100, done: false, get downloaded () { throw new Error('Unselected progress was read') } }
    ]
    const snapshotSession = {
      infoHash: 'test', ready: true,
      torrent: { ready: true, files: snapshotFiles, length: 200, numPeers: 1, downloadSpeed: 10 },
      download: { fileIndices: [0], status: 'downloading', filesMeta: [] }
    }
    const snapshot = service._sessionSnapshot(snapshotSession)
    assert.equal(snapshot.files[0].progress, 0.25)
    assert.equal(snapshot.download.downloadedBytes, 25)
    service._sessionSnapshot(snapshotSession)
    assert.equal(progressReads, 1)
    console.log('ok  cached download progress')

    await service.addMagnet(seeded.magnetURI)
    // Re-adding the same torrent must not create a second session.
    const again = await service.addMagnet(seeded.magnetURI)
    assert.equal(again.existing, true)

    await waitFor(
      () => service.getSnapshot().torrents.find((torrent) => torrent.infoHash === infoHash)?.ready,
      { label: 'torrent metadata' }
    )
    console.log('ok  magnet metadata ready')

    assert.ok(fs.existsSync(path.join(dataDir, 'torrents', `${infoHash}.torrent`)), 'torrent file should be saved')

    // 5. Streaming with byte ranges.
    const stream = await service.streamFile(infoHash, 0)
    assert.ok(stream.url.includes(`/torrent/${infoHash}/0`), 'supported audio should stream directly')
    assert.ok(stream.duration > 0, 'the original duration should be available')
    assert.ok(stream.size > 1024, 'sample video should be larger than 1 KB')

    const partial = await fetch(stream.url, { headers: { Range: 'bytes=0-1023' } })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), `bytes 0-1023/${stream.size}`)
    assert.equal(Buffer.from(await partial.arrayBuffer()).length, 1024)

    const head = await fetch(stream.url, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-length'), String(stream.size))

    const multi = await fetch(stream.url, { headers: { Range: 'bytes=0-1,5-6' } })
    assert.equal(multi.status, 200, 'multiple ranges should fall back to the full 200 response')
    await multi.arrayBuffer()

    const bad = await fetch(stream.url, { headers: { Range: `bytes=${stream.size + 10}-` } })
    assert.equal(bad.status, 416)
    assert.equal(bad.headers.get('content-range'), `bytes */${stream.size}`)
    console.log('ok  range streaming')

    // Direct-play files with multiple audio tracks expose the tracks and force
    // a transcode when a non-default track is selected.
    await service.addMagnet(multiSeeded.magnetURI)
    await waitFor(
      () => service.getSnapshot().torrents.find((torrent) => torrent.infoHash === multiHash)?.ready,
      { label: 'multi-audio torrent metadata' }
    )
    const directDefault = await service.streamFile(multiHash, 0)
    assert.equal(directDefault.transcode, false, 'MP4/AAC stays direct-play on the default track')
    assert.equal(directDefault.audioIndex, 0)
    assert.equal(directDefault.audios.length, 2, 'probe lists both audio tracks')
    assert.ok(directDefault.url.includes(`/torrent/${multiHash}/0`))
    const directTrack = await service.streamFile(multiHash, 0, { audioIndex: 1 })
    assert.equal(directTrack.transcode, true, 'selecting a non-default track forces a transcode')
    assert.equal(directTrack.audioIndex, 1)
    assert.ok(directTrack.url.includes('/transcode/torrent/'))
    assert.ok(directTrack.url.includes('audio=1'))
    const directInvalid = await service.streamFile(multiHash, 0, { audioIndex: 9 })
    assert.equal(directInvalid.audioIndex, 0, 'invalid audio tracks fall back to the default')
    assert.equal(directInvalid.transcode, false)
    console.log('ok  direct-play audio tracks')

    const multiLocal = await service.addLocalVideo(multiAudioPath)
    const localDefault = await service.getLibraryMediaInfo(multiLocal.id)
    assert.equal(localDefault.transcode, false, 'direct-play Library file stays direct on the default track')
    assert.equal(localDefault.audioIndex, 0)
    assert.equal(localDefault.audios.length, 2, 'Library probe lists both audio tracks')
    const localTrack = await service.getLibraryMediaInfo(multiLocal.id, { audioIndex: 1 })
    assert.equal(localTrack.transcode, true, 'Library audio track selection forces a transcode')
    assert.equal(localTrack.audioIndex, 1)
    const localInvalid = await service.getLibraryMediaInfo(multiLocal.id, { audioIndex: 9 })
    assert.equal(localInvalid.audioIndex, 0)
    assert.equal(localInvalid.transcode, false)
    const localEntry = service.getSnapshot().library.find((item) => item.id === multiLocal.id)
    const localAudioUrl = new URL(localEntry.url)
    localAudioUrl.searchParams.set('audio', '1')
    const localAudioResponse = await fetch(localAudioUrl)
    assert.equal(localAudioResponse.status, 200)
    assert.match(localAudioResponse.headers.get('content-type') || '', /video\/mp4/)
    await localAudioResponse.arrayBuffer()
    const audioCache = service._transcodeCachePath(localEntry, false, 1, fs.statSync(multiAudioPath))
    assert.match(audioCache, /-a1-\d+-\d+\.mp4$/)
    await waitFor(() => fs.existsSync(audioCache), { label: 'selected audio track cache' })
    await service.deleteLibraryItem(multiLocal.id)
    assert.equal(fs.existsSync(audioCache), false, 'deleting the Library item removes audio track caches')
    console.log('ok  library audio tracks')

    // Named HEVC files start immediately and still obtain a duration for MSE.
    const namedFile = service.sessions.get(infoHash).torrent.files[0]
    const originalName = namedFile.name
    const probeKey = `torrent:${infoHash}:0`
    service._probeCache.delete(probeKey)
    service._probeStore.delete(probeKey)
    try {
      namedFile.name = 'sample.x265.mp4'
      const first = await service.streamFile(infoHash, 0)
      assert.equal(first.videoTranscode, true)
      await service._probeCache.get(probeKey)
      const upgraded = await service.streamFile(infoHash, 0)
      assert.ok(upgraded.duration > 0, 'background probe should supply the duration')
    } finally {
      namedFile.name = originalName
    }
    console.log('ok  background duration probe')

    // 6. Rejecting nonsense input.
    const magnetLink = 'magnet:?xt=urn:btih:abc&dn=Test'
    assert.equal(extractMagnetUrl(magnetLink), magnetLink)
    assert.equal(extractMagnetUrl('not a magnet'), null)
    assert.deepEqual(
      collectMagnetUrls(['electron', '--no-sandbox', magnetLink, magnetLink, 'other']),
      [magnetLink]
    )
    console.log('ok  magnet link parsing')
    await assert.rejects(() => service.addMagnet('not a magnet'), /not a magnet/i)
    await assert.rejects(() => service.streamFile(infoHash, 9999), /not in the torrent/i)
    console.log('ok  input validation')

    // A failed probe must not prevent a later attempt from succeeding.
    const ffmpegPath = service._ffmpegPath
    service._ffmpegPath = path.join(tmpRoot, 'missing-ffmpeg')
    assert.equal(await service._probeMedia(samplePath, 'retry:test'), null)
    assert.equal(service._probeCache.has('retry:test'), false)
    service._ffmpegPath = ffmpegPath
    assert.equal((await service._probeMedia(samplePath, 'retry:test')).videoCodec, 'h264')
    console.log('ok  probe retry')

    // 7. Subtitle conversion (SRT -> WebVTT).
    const subtitle = await service.subtitleFromFile(
      'sample.srt',
      Buffer.from('1\n00:00:01,000 --> 00:00:02,500\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld\n')
    )
    assert.match(subtitle.vtt, /^WEBVTT/)
    assert.match(subtitle.vtt, /00:01\.000 --> 00:02\.500/)
    assert.match(subtitle.vtt, /Hello/)
    await assert.rejects(() => service.subtitleFromFile('sample.txt', Buffer.from('x')), /not a subtitle file/)

    // Legacy encodings and BOMs must not garble subtitles.
    const latin1 = await service.subtitleFromFile(
      'latin1.srt',
      Buffer.from([0x31, 0x0a, 0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x31, 0x2c, 0x30, 0x30, 0x30, 0x20, 0x2d, 0x2d, 0x3e, 0x20, 0x30, 0x30, 0x3a, 0x30, 0x30, 0x3a, 0x30, 0x32, 0x2c, 0x30, 0x30, 0x30, 0x0a, 0x43, 0x61, 0x66, 0xe9, 0x0a])
    )
    assert.match(latin1.vtt, /Café/)
    const utf16 = await service.subtitleFromFile(
      'utf16.srt',
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello UTF-16\n', 'utf16le')])
    )
    assert.match(utf16.vtt, /Hello UTF-16/)
    const bomVtt = await service.subtitleFromFile(
      'bom.vtt',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nBOM\n')])
    )
    assert.match(bomVtt.vtt, /^WEBVTT/)
    assert.equal((bomVtt.vtt.match(/WEBVTT/g) || []).length, 1, 'BOM must not duplicate the WEBVTT header')
    console.log('ok  subtitle conversion')

    // 8. Embedded + sidecar subtitles for a Library file.
    const libraryFileName = 'subs-test.mkv'
    const libraryVideo = path.join(downloadDir, libraryFileName)
    const embeddedSrt = path.join(tmpRoot, 'embedded.srt')
    await fsp.writeFile(embeddedSrt, '1\n00:00:01,000 --> 00:00:02,500\nHello embedded\n')
    const mux = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', samplePath, '-i', embeddedSrt,
      '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'srt',
      '-metadata:s:s:0', 'language=eng', libraryVideo
    ], { encoding: 'utf8' })
    assert.equal(mux.status, 0, mux.stderr)
    await fsp.writeFile(path.join(downloadDir, 'subs-test.srt'), '1\n00:00:01,000 --> 00:00:02,500\nHello sidecar\n')

    const libraryId = 'subtest:0'
    service.state.library.push({
      id: libraryId,
      infoHash: 'subtest',
      fileIndex: 0,
      title: 'Subs test',
      fileName: libraryFileName,
      relativePath: libraryFileName,
      size: fs.statSync(libraryVideo).size,
      mediaType: 'video',
      addedAt: new Date().toISOString()
    })
    const tracks = await service.listSubtitles({ kind: 'library', id: libraryId })
    const embedded = tracks.find((track) => track.id.startsWith('embedded:'))
    const sidecar = tracks.find((track) => track.id === 'sidecar:subs-test.srt')
    assert.ok(embedded, 'embedded subtitle should be listed')
    assert.equal(embedded.language, 'en', 'embedded subtitle language is normalized')
    assert.ok(sidecar, 'sidecar subtitle should be listed')
    const embeddedText = await service.loadSubtitle({ kind: 'library', id: libraryId }, embedded.id)
    assert.match(embeddedText.vtt, /Hello embedded/)
    const sidecarText = await service.loadSubtitle({ kind: 'library', id: libraryId }, sidecar.id)
    assert.match(sidecarText.vtt, /Hello sidecar/)
    assert.equal(service.getLibraryItemPath(libraryId), libraryVideo)
    assert.throws(() => service.getLibraryItemPath('missing:0'), /no longer in your Library/)

    // Deleting a Library item removes its sidecars, saved metadata and probe cache.
    const deleteName = 'delete-test.mkv'
    const deletePath = path.join(downloadDir, deleteName)
    await fsp.copyFile(libraryVideo, deletePath)
    await fsp.writeFile(path.join(downloadDir, 'delete-test.srt'), '1\n00:00:01,000 --> 00:00:02,000\nBye\n')
    await fsp.writeFile(path.join(downloadDir, 'delete-test.en.vtt'), 'WEBVTT\n\n')
    await fsp.writeFile(path.join(service.torrentsDir, 'deltest.torrent'), 'torrent')
    service.state.library.push({
      id: 'deltest:0', infoHash: 'deltest', fileIndex: 0, title: 'Delete test',
      fileName: deleteName, relativePath: deleteName, size: fs.statSync(deletePath).size,
      mediaType: 'video', addedAt: new Date().toISOString()
    })
    await service._probeMedia(deletePath, `local:deltest:0:${fs.statSync(deletePath).size}:${fs.statSync(deletePath).mtimeMs}`)
    assert.ok([...service._probeStore.keys()].some((key) => key.startsWith('local:deltest:0:')), 'probe cache should be populated')
    await service.setPlaybackProgress({ kind: 'library', id: 'deltest:0' }, 30, 120)
    assert.equal(service.state.library.find((item) => item.id === 'deltest:0')?.progress, 30)
    service.state.streamProgress['deltest:0'] = { position: 30, duration: 120, updatedAt: new Date().toISOString() }
    await service.deleteLibraryItem('deltest:0')
    assert.equal(fs.existsSync(deletePath), false)
    assert.equal(fs.existsSync(path.join(downloadDir, 'delete-test.srt')), false, 'sidecar subtitles should be deleted')
    assert.equal(fs.existsSync(path.join(downloadDir, 'delete-test.en.vtt')), false, 'saved sidecar subtitles should be deleted')
    assert.equal(fs.existsSync(path.join(service.torrentsDir, 'deltest.torrent')), false, 'saved torrent metadata should be deleted')
    assert.equal([...service._probeStore.keys()].some((key) => key.startsWith('local:deltest:0:')), false, 'probe cache entries should be deleted')
    assert.equal(service.state.streamProgress['deltest:0'], undefined, 'playback progress should be deleted')
    console.log('ok  library subtitles')

    // HEVC is not reliably decoded by Electron on Linux. Library playback
    // should produce H.264 and cache the converted video for range requests.
    const hevcName = 'hevc-test.x265.mkv'
    const hevcPath = path.join(downloadDir, hevcName)
    const hevc = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', samplePath,
      '-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error',
      '-c:a', 'copy', hevcPath
    ], { encoding: 'utf8' })
    assert.equal(hevc.status, 0, hevc.stderr)
    const hevcId = 'hevctest:0'
    service.state.library.push({
      id: hevcId, infoHash: 'hevctest', fileIndex: 0, title: 'HEVC test',
      fileName: hevcName, relativePath: hevcName, size: fs.statSync(hevcPath).size,
      mediaType: 'video', addedAt: new Date().toISOString()
    })
    const hevcEntry = service.getSnapshot().library.find((entry) => entry.id === hevcId)
    const converted = await fetch(hevcEntry.url)
    assert.equal(converted.status, 200)
    const convertedPath = path.join(tmpRoot, 'converted.mp4')
    await fsp.writeFile(convertedPath, Buffer.from(await converted.arrayBuffer()))
    const convertedProbe = await service._probeMedia(convertedPath, 'converted:test')
    assert.equal(convertedProbe?.videoCodec, 'h264')
    const videoCache = service._transcodeCachePath(hevcEntry, true, 0, fs.statSync(hevcPath))
    assert.match(videoCache, /-video-\d+-\d+\.mp4$/)
    await waitFor(() => fs.existsSync(videoCache), { label: 'video conversion cache' })
    const cachedRange = await fetch(hevcEntry.url, { headers: { Range: 'bytes=0-1023' } })
    assert.equal(cachedRange.status, 206)
    await cachedRange.arrayBuffer()
    const transcodeArgs = service._streamTranscodeArgs('input.mp4')
    assert.equal(transcodeArgs[transcodeArgs.indexOf('-probesize') + 1], '5000000', 'transcode probe size is raised')
    assert.equal(transcodeArgs[transcodeArgs.indexOf('-analyzeduration') + 1], '5000000', 'transcode analyze duration is raised')
    const touched = new Date(Date.now() + 5000)
    fs.utimesSync(hevcPath, touched, touched)
    const refreshedCache = service._transcodeCachePath(hevcEntry, true, 0, fs.statSync(hevcPath))
    assert.notEqual(refreshedCache, videoCache, 'transcode cache path changes when the source file changes')
    const refreshed = await fetch(hevcEntry.url)
    assert.equal(refreshed.status, 200)
    await refreshed.arrayBuffer()
    await waitFor(() => fs.existsSync(refreshedCache), { label: 'refreshed video conversion cache' })
    console.log('ok  HEVC conversion and cached seeking')

    // AC-3 in Matroska can leave the Electron player without an audio track.
    const ac3Name = 'audio-test.mkv'
    const ac3Path = path.join(downloadDir, ac3Name)
    const ac3 = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', samplePath,
      '-c:v', 'copy', '-c:a', 'ac3', ac3Path
    ], { encoding: 'utf8' })
    assert.equal(ac3.status, 0, ac3.stderr)
    const audioId = 'audiotest:0'
    service.state.library.push({
      id: audioId, infoHash: 'audiotest', fileIndex: 0, title: 'Audio test',
      fileName: ac3Name, relativePath: ac3Name, size: fs.statSync(ac3Path).size,
      mediaType: 'video', addedAt: new Date().toISOString()
    })
    const audioEntry = service.getSnapshot().library.find((entry) => entry.id === audioId)
    assert.ok((await service.getLibraryMediaInfo(audioId)).duration > 0)
    await assert.rejects(() => service.getLibraryMediaInfo('missing'), /no longer in your Library/)
    const audioResponse = await fetch(audioEntry.url)
    assert.equal(audioResponse.status, 200)
    const audioOutput = path.join(tmpRoot, 'audio-converted.mp4')
    await fsp.writeFile(audioOutput, Buffer.from(await audioResponse.arrayBuffer()))
    const audioProbe = await service._probeMedia(audioOutput, 'audio-converted:test')
    assert.equal(audioProbe?.audioCodec, 'aac')
    assert.equal(audioProbe?.videoCodec, 'h264')
    console.log('ok  AC-3 audio conversion')

    if (process.platform === 'linux') {
      // Compatible Matroska must retain byte-range seeking on the original.
      const name = 'av1-opus-test.mkv'
      const original = path.join(downloadDir, name)
      const av1 = spawnSync(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y', '-i', samplePath,
        '-c:v', 'libaom-av1', '-cpu-used', '8', '-threads', '2',
        '-c:a', 'libopus', original
      ], { encoding: 'utf8' })
      assert.equal(av1.status, 0, av1.stderr)
      service.state.library.push({
        id: 'av1test:0', infoHash: 'av1test', fileIndex: 0, title: 'AV1 test',
        fileName: name, relativePath: name, size: fs.statSync(original).size,
        mediaType: 'video', addedAt: new Date().toISOString()
      })
      assert.equal((await service.getLibraryMediaInfo('av1test:0')).transcode, false)
      const entry = service.getSnapshot().library.find((item) => item.id === 'av1test:0')
      const range = await fetch(entry.url, { headers: { Range: 'bytes=100-1099' } })
      assert.equal(range.status, 206)
      assert.deepEqual(Buffer.from(await range.arrayBuffer()), fs.readFileSync(original).subarray(100, 1100))
      console.log('ok  native AV1/Opus Matroska range seeking')
    }

    // 9. Cache info and clearing.
    await fsp.writeFile(path.join(service.transcodesDir, 'cache-test.mp4'), 'cache')
    const cacheBefore = await service.getCacheInfo()
    assert.ok(cacheBefore.transcode.files >= 1, 'transcode cache should have a file')
    assert.ok(cacheBefore.transcode.bytes >= 5)
    const cacheAfter = await service.clearCache('transcode')
    assert.equal(cacheAfter.transcode.files, 0, 'transcode cache should be empty after clearing')
    assert.equal(fs.existsSync(path.join(service.transcodesDir, 'cache-test.mp4')), false)
    const activeTemp = path.join(service.transcodesDir, 'active-cache.mp4.123.456.tmp')
    const busyCache = path.join(service.transcodesDir, 'busy-cache.mp4')
    await fsp.writeFile(activeTemp, 'active')
    await fsp.writeFile(busyCache, 'busy')
    service._transcodeJobs.set(busyCache, true)
    await service.clearCache('transcode')
    assert.equal(fs.existsSync(activeTemp), true, 'active transcode temp files are kept')
    assert.equal(fs.existsSync(busyCache), true, 'active transcode cache targets are kept')
    service._transcodeJobs.delete(busyCache)
    await fsp.unlink(activeTemp)
    await fsp.unlink(busyCache)
    console.log('ok  cache info and clear')

    // Playback progress persists per Library item and per torrent file.
    await service.setPlaybackProgress({ kind: 'library', id: libraryId }, 120, 600)
    const progressEntry = service.state.library.find((item) => item.id === libraryId)
    assert.equal(progressEntry.progress, 120)
    assert.equal(progressEntry.duration, 600)
    assert.ok(progressEntry.lastPlayedAt)
    const mediaInfo = await service.getLibraryMediaInfo(libraryId)
    assert.equal(mediaInfo.progress, 120)
    await service.setPlaybackProgress({ kind: 'library', id: libraryId }, 599, 600)
    assert.equal(service.state.library.find((item) => item.id === libraryId).progress, null, 'near-end progress should clear')
    await service.setPlaybackProgress({ kind: 'library', id: libraryId }, 120, 600)
    await service.setPlaybackProgress({ kind: 'torrent', infoHash, fileIndex: 0 }, 30, 120)
    assert.equal(service.state.streamProgress[`${infoHash}:0`].position, 30)
    const progressSnapshot = service.getSnapshot()
    assert.equal(progressSnapshot.torrents.find((torrent) => torrent.infoHash === infoHash).files[0].playback.position, 30)
    const streamWithProgress = await service.streamFile(infoHash, 0)
    assert.equal(streamWithProgress.playback.position, 30)
    await service.setPlaybackProgress({ kind: 'torrent', infoHash, fileIndex: 0 }, 2, 120)
    assert.equal(service.state.streamProgress[`${infoHash}:0`], undefined, 'progress under 5s should clear')
    await service.setPlaybackProgress({ kind: 'torrent', infoHash, fileIndex: 0 }, 30, 120)
    await service._saveState()

    // 10. Probe results persist, so a second session skips ffmpeg.
    await service._probeSaveChain
    const storedProbes = JSON.parse(fs.readFileSync(path.join(dataDir, 'probe-cache.json'), 'utf8'))
    assert.ok(storedProbes[`torrent:${infoHash}:0`], 'probe result should be persisted')
    await service.destroy()
    service = null

    const secondService = new TorrentService({ dataDir, downloadDir, appVersion: 'test' })
    await secondService.init()
    try {
      assert.ok(secondService._probeCache.has(`torrent:${infoHash}:0`), 'probe cache should load on start')
      const restoredEntry = secondService.state.library.find((item) => item.id === libraryId)
      assert.equal(restoredEntry.progress, 120, 'library progress should persist')
      assert.equal(restoredEntry.duration, 600)
      assert.equal(secondService.state.streamProgress[`${infoHash}:0`].position, 30, 'torrent progress should persist')
      assert.equal(secondService.getSnapshot().library.find((item) => item.id === libraryId).progress, 120)
      const subtitleProbe = Object.entries(storedProbes).find(([, value]) => value.subtitles?.length)
      assert.ok(subtitleProbe, 'embedded subtitle information should be saved')
      const restored = await secondService._probeCache.get(subtitleProbe[0])
      assert.deepEqual(restored.subtitles, subtitleProbe[1].subtitles)
      await secondService.clearCache('probe')
      assert.equal(secondService._probeStore.size, 0, 'probe cache should be empty after clearing')
      assert.equal(fs.existsSync(path.join(dataDir, 'probe-cache.json')), false)
    } finally {
      await secondService.destroy()
    }
    console.log('ok  probe cache persistence')

    // 10. Online subtitles: title resolution, scoring, download, conversion.
    const jsonResponse = (data) => ({ ok: true, status: 200, json: async () => data })
    const fileResponse = (text) => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from(text) })
    const mockFetch = async (url) => {
      if (url.includes('/catalog/movie/top/search=')) {
        return jsonResponse({ metas: [{ imdb_id: 'tt1375666', name: 'Inception', type: 'movie', releaseInfo: '2010' }] })
      }
      if (url.includes('/catalog/series/top/search=')) {
        return jsonResponse({ metas: [{ imdb_id: 'tt0944947', name: 'Game of Thrones', type: 'series', releaseInfo: '2011–2019' }] })
      }
      if (url.includes('/subtitles/movie/tt1375666.json')) {
        return jsonResponse({
          subtitles: [
            { url: 'https://subs5.strem.io/x/file/1', lang: 'fre', subtitleFileName: 'Inception.2010.FR.srt' },
            { url: 'https://subs5.strem.io/x/file/2', lang: 'eng', subtitleFileName: 'Inception.2010.1080p.BluRay.x264-GROUP.srt', movieReleaseName: 'Inception.2010.1080p.BluRay.x264-GROUP' },
            { url: 'https://evil.example/x/file/9', lang: 'eng', subtitleFileName: 'Inception.2010.Evil.srt' }
          ]
        })
      }
      if (url.includes('/subtitles/series/tt0944947:1:1.json')) {
        return jsonResponse({
          subtitles: [
            { url: 'https://subs5.strem.io/x/file/3', lang: 'eng', subtitleFileName: 'Game.of.Thrones.S01E01.1080p.srt' }
          ]
        })
      }
      if (url.includes('/subtitles/series/tt2560140:1:5.json')) {
        return jsonResponse({
          subtitles: [
            { url: 'https://subs5.strem.io/x/file/4', lang: 'eng', subtitleFileName: 'Attack.on.Titan.S01E05.srt' }
          ]
        })
      }
      if (url === 'https://subs5.strem.io/x/file/2') {
        return fileResponse('1\n00:00:01,000 --> 00:00:02,000\nOnline subtitle\n')
      }
      if (url === 'https://subs5.strem.io/x/file/3') {
        return fileResponse('1\n00:00:01,000 --> 00:00:02,000\nSeries subtitle\n')
      }
      throw new Error(`unexpected fetch: ${url}`)
    }
    const onlineService = new TorrentService({ dataDir, downloadDir, appVersion: 'test', fetchImpl: mockFetch })
    await onlineService.init()
    try {
      const target = { kind: 'library', id: 'subtest:0' }
      const search = await onlineService.searchOnlineSubtitles(target, {
        hint: 'Inception.2010.1080p.BluRay.x264-GROUP.mkv',
        preferredLanguage: 'en'
      })
      assert.equal(search.resolvedTitle, 'Inception')
      assert.equal(search.tracks.length, 2, 'disallowed subtitle hosts are ignored')
      assert.match(search.tracks[0].label, /English/)
      await assert.rejects(() => onlineService._fetchSubtitleFile('https://evil.example/x/file/9', 1024), /not valid/)
      await assert.rejects(() => onlineService._fetchSubtitleFile('http://subs5.strem.io/x/file/1', 1024), /not valid/)
      assert.equal(search.defaultId, search.tracks[0].id)
      const downloaded = await onlineService.loadSubtitle(target, search.defaultId)
      assert.match(downloaded.vtt, /^WEBVTT/)
      assert.match(downloaded.vtt, /Online subtitle/)

      // Series names must resolve to the series id + season/episode, with the
      // show name parsed out of the release name.
      const seriesSearch = await onlineService.searchOnlineSubtitles(target, {
        hint: 'Game.of.Thrones.S01E01.1080p.BluRay.x264-GROUP.mkv',
        preferredLanguage: 'en'
      })
      assert.equal(seriesSearch.resolvedTitle, 'Game of Thrones')
      assert.equal(seriesSearch.tracks.length, 1)
      assert.equal(seriesSearch.defaultId, seriesSearch.tracks[0].id)

      // Known catalog id (anime): no title guessing, the romaji name is ignored.
      const animeSearch = await onlineService.searchOnlineSubtitles(target, {
        hint: '[SubsPlease] Shingeki no Kyojin - 05 (1080p).mkv',
        preferredLanguage: 'en',
        imdbId: 'tt2560140',
        imdbType: 'series'
      })
      assert.equal(animeSearch.tracks.length, 1)
    } finally {
      await onlineService.destroy()
    }
    console.log('ok  online subtitles')

    // Catalog requests carry the genre extra in the right order and paginate with skip.
    const requestedUrls = []
    const catalogService = createCatalogService({
      fetchImpl: async (url) => {
        requestedUrls.push(url)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            metas: [{ imdb_id: 'tt0111161', name: 'The Shawshank Redemption', type: 'movie', releaseInfo: '1994' }],
            hasMore: true
          })
        }
      }
    })
    const byGenre = await catalogService.fetchCatalog('movie', 'top', 'Action')
    assert.equal(byGenre.length, 1)
    assert.match(requestedUrls.at(-1), /\/catalog\/movie\/top\/genre=Action\.json$/)
    const catalogPage = await catalogService.fetchCatalogPage('movie', 'top', 'Action', { skip: 50 })
    assert.equal(catalogPage.items.length, 1)
    assert.equal(catalogPage.hasMore, true)
    assert.equal(catalogPage.nextSkip, 51)
    assert.match(requestedUrls.at(-1), /\/catalog\/movie\/top\/genre=Action&skip=50\.json$/)
    await catalogService.searchCatalog('series', 'breaking bad', 'Drama')
    assert.match(requestedUrls.at(-1), /\/catalog\/series\/top\/genre=Drama&search=breaking%20bad\.json$/)
    await assert.rejects(() => catalogService.fetchCatalog('movie', 'top', 'bad/genre'), /not valid/)
    console.log('ok  catalog genre extras and pagination')

    // Anime discovery maps AniList entries onto IMDb ids and paginates with page/genre.
    let lastAnimeListBody = null
    const animeService = createAnimeService({
      fetchImpl: async (url, init) => {
        if (url === 'https://graphql.anilist.co') {
          const body = JSON.parse(init.body)
          if (body.query.includes('Page')) {
            lastAnimeListBody = body
            return {
              ok: true,
              status: 200,
              json: async () => ({
                data: {
                  Page: {
                    pageInfo: { hasNextPage: true },
                    media: [{
                      id: 21,
                      title: { romaji: 'One Piece', english: 'One Piece' },
                      startDate: { year: 1999 },
                      coverImage: { large: 'https://s4.anilist.co/x.jpg' },
                      averageScore: 88,
                      episodes: 3,
                      format: 'TV'
                    }]
                  }
                }
              })
            }
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: {
                Media: {
                  id: 21,
                  title: { romaji: 'One Piece', english: 'One Piece' },
                  description: '<i>Pirates</i><br>Adventure',
                  startDate: { year: 1999 },
                  coverImage: { large: 'https://s4.anilist.co/x.jpg' },
                  averageScore: 88,
                  episodes: 3,
                  format: 'TV',
                  genres: ['Action'],
                  duration: 24
                }
              }
            })
          }
        }
        if (url.includes('/catalog/series/top/search=')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ metas: [{ imdb_id: 'tt0388629', name: 'One Piece', type: 'series', releaseInfo: '1999–' }] })
          }
        }
        throw new Error(`unexpected fetch: ${url}`)
      }
    })
    const animeList = await animeService.listAnime({})
    assert.equal(animeList.length, 1)
    assert.equal(animeList[0].id, 'anilist:21')
    assert.equal(animeList[0].rating, '8.8')
    const animePage = await animeService.listAnimePage({ page: 2, genre: 'Action', sort: 'score' })
    assert.equal(animePage.items.length, 1)
    assert.equal(animePage.hasMore, true)
    assert.equal(animePage.page, 2)
    assert.equal(lastAnimeListBody.variables.page, 2)
    assert.equal(lastAnimeListBody.variables.genre, 'Action')
    assert.deepEqual(lastAnimeListBody.variables.sort, ['SCORE_DESC'])
    await assert.rejects(() => animeService.listAnimePage({ genre: 'bad/genre' }), /not valid/)
    const animeMeta = await animeService.getAnimeMeta('anilist:21')
    assert.equal(animeMeta.imdbId, 'tt0388629')
    assert.equal(animeMeta.description, 'Pirates Adventure')
    assert.equal(animeMeta.videos.length, 3)
    assert.equal(animeMeta.videos[0].id, 'tt0388629:1:1')
    console.log('ok  anime discovery')

    // 11. Download queue: one active slot; pause/cancel promote the next.
    const queueDataDir = path.join(tmpRoot, 'queue-data')
    const queueDownloadDir = path.join(tmpRoot, 'queue-downloads')
    const sampleBuffer = fs.readFileSync(samplePath)
    const seedExtra = (name) => new Promise((resolve, reject) => {
      const torrent = seeder.seed(sampleBuffer, { name, announce: [trackerUrl] }, resolve)
      torrent.on('error', reject)
    })
    const queuedA = await seedExtra('queue-a.mp4')
    const queuedB = await seedExtra('queue-b.mp4')
    const queuedC = await seedExtra('queue-c.mp4')
    const hashA = String(queuedA.infoHash).toLowerCase()
    const hashB = String(queuedB.infoHash).toLowerCase()
    const hashC = String(queuedC.infoHash).toLowerCase()

    const queueService = new TorrentService({
      dataDir: queueDataDir,
      downloadDir: queueDownloadDir,
      appVersion: 'test',
      maxActiveDownloads: 1
    })
    await queueService.init()
    try {
      await queueService.addMagnet(queuedA.magnetURI)
      await queueService.addMagnet(queuedB.magnetURI)
      await queueService.addMagnet(queuedC.magnetURI)
      await waitFor(
        () => queueService.getSnapshot().torrents.filter((torrent) => torrent.ready).length === 3,
        { label: 'queue torrents ready' }
      )

      // Stop uploading so downloads cannot complete mid-test.
      queuedA.pause()
      queuedB.pause()
      queuedC.pause()

      const findDownload = (hash) => queueService.getSnapshot().torrents.find((torrent) => torrent.infoHash === hash)?.download

      await queueService.downloadFiles(hashA, [0])
      assert.equal(findDownload(hashA)?.status, 'downloading')

      const sidecarPath = path.join(queueDownloadDir, 'queue-b.en.vtt')
      await queueService.downloadWithSubtitle(
        { kind: 'torrent', infoHash: hashB, fileIndex: 0 },
        { vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nQueued subtitle\n', language: 'en' }
      )
      assert.ok(fs.existsSync(sidecarPath), 'subtitle sidecar should be written')
      assert.equal(findDownload(hashB)?.status, 'queued')
      assert.equal(findDownload(hashB)?.queuePosition, 1)
      assert.equal(findDownload(hashB)?.queueLength, 1)

      await queueService.downloadFiles(hashC, [0])
      assert.equal(findDownload(hashC)?.status, 'queued')
      assert.equal(findDownload(hashC)?.queuePosition, 2)
      assert.equal(findDownload(hashC)?.queueLength, 2)

      // Queue controls: reorder queued items, pause/resume a queued item.
      const movedUp = await queueService.moveDownloadInQueue(hashC, 'up')
      assert.equal(movedUp.moved, true)
      assert.equal(movedUp.queuePosition, 1)
      assert.equal(findDownload(hashC)?.queuePosition, 1)
      assert.equal(findDownload(hashB)?.queuePosition, 2)
      const movedDown = await queueService.moveDownloadInQueue(hashC, 'down')
      assert.equal(movedDown.moved, true)
      assert.equal(movedDown.queuePosition, 2)
      assert.equal(findDownload(hashB)?.queuePosition, 1)
      assert.equal(findDownload(hashC)?.queuePosition, 2)
      assert.equal((await queueService.moveDownloadInQueue(hashB, 'up')).moved, false)
      assert.equal((await queueService.moveDownloadInQueue(hashC, 'down')).moved, false)
      await assert.rejects(() => queueService.moveDownloadInQueue(hashB, 'sideways'), /direction/i)

      await queueService.pauseDownload(hashB)
      assert.equal(findDownload(hashB)?.status, 'paused', 'a queued download can be paused')
      assert.equal(findDownload(hashC)?.queuePosition, 1)
      assert.equal(findDownload(hashC)?.queueLength, 1)
      await queueService.resumeDownload(hashB)
      assert.equal(findDownload(hashB)?.status, 'queued')
      assert.equal(findDownload(hashB)?.queuePosition, 2, 'resuming a queued item puts it at the back')
      assert.equal(findDownload(hashC)?.queuePosition, 1)
      await queueService.removeTorrent(hashC)
      assert.equal(findDownload(hashB)?.queuePosition, 1)

      await queueService.pauseDownload(hashA)
      assert.equal(findDownload(hashB)?.status, 'downloading', 'pausing the active download should start the next')

      await queueService.resumeDownload(hashA)
      assert.equal(findDownload(hashA)?.status, 'queued', 'the concurrency limit must hold')

      await queueService.setPlaybackProgress({ kind: 'torrent', infoHash: hashB, fileIndex: 0 }, 20, 100)
      assert.equal(queueService.state.streamProgress[`${hashB}:0`].position, 20)
      await queueService.removeTorrent(hashB)
      assert.equal(findDownload(hashA)?.status, 'downloading', 'cancelling the active download should start the queued one')
      assert.equal(fs.existsSync(sidecarPath), false, 'cancelling a download should remove its subtitle sidecar')
      assert.equal(queueService.state.streamProgress[`${hashB}:0`], undefined, 'cancelling a download should clear its playback progress')
    } finally {
      await queueService.destroy()
    }

    const graceDataDir = path.join(tmpRoot, 'grace-data')
    const graceDownloadDir = path.join(tmpRoot, 'grace-downloads')
    const graceService = new TorrentService({
      dataDir: graceDataDir,
      downloadDir: graceDownloadDir,
      appVersion: 'test',
      maxActiveDownloads: 1
    })
    await graceService.init()
    try {
      queuedA.resume()
      queuedB.resume()
      queuedC.resume()
      await graceService.addMagnet(queuedA.magnetURI)
      await graceService.addMagnet(queuedB.magnetURI)
      await graceService.addMagnet(queuedC.magnetURI)
      await waitFor(
        () => graceService.getSnapshot().torrents.filter((torrent) => torrent.ready).length === 3,
        { label: 'grace torrents ready' }
      )
      queuedA.pause()
      queuedB.pause()
      queuedC.pause()
      const findGrace = (hash) => graceService.getSnapshot().torrents.find((torrent) => torrent.infoHash === hash)?.download
      await graceService.downloadFiles(hashA, [0])
      await graceService.downloadFiles(hashB, [0])
      await graceService.downloadFiles(hashC, [0])
      const sessionB = graceService.sessions.get(hashB)
      sessionB.ready = false
      sessionB.download.queuedAt = new Date(Date.now() - 20000).toISOString()
      await graceService.pauseDownload(hashA)
      assert.equal(findGrace(hashC)?.status, 'downloading', 'a ready download starts after the not-ready head exceeds the grace period')
      assert.equal(findGrace(hashB)?.status, 'queued', 'the not-ready download stays queued')
      sessionB.ready = true
      await graceService.pauseDownload(hashC)
      assert.equal(findGrace(hashB)?.status, 'downloading', 'a skipped download starts once it becomes ready')
    } finally {
      await graceService.destroy()
    }
    console.log('ok  download queue')

    // 12. Catalog metadata is kept with downloaded files.
    const entityDataDir = path.join(tmpRoot, 'entity-data')
    const entityDownloadDir = path.join(tmpRoot, 'entity-downloads')
    const posterUrl = 'https://images.metahub.space/poster/medium/tt1234567.jpg'
    const entityService = new TorrentService({
      dataDir: entityDataDir,
      downloadDir: entityDownloadDir,
      appVersion: 'test',
      fetchImpl: async (url) => {
        if (url !== posterUrl) throw new Error(`unexpected fetch: ${url}`)
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          arrayBuffer: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
        }
      }
    })
    await entityService.init()
    try {
      const episodeSeed = await seedExtra('Show.S01E02.mp4')
      const entityHash = String(episodeSeed.infoHash).toLowerCase()
      await entityService.addMagnet(episodeSeed.magnetURI, {
        entity: { id: 'tt1234567', type: 'series', title: 'Test Show', poster: posterUrl }
      })
      await waitFor(
        () => entityService.getSnapshot().torrents.find((torrent) => torrent.infoHash === entityHash)?.ready,
        { label: 'entity torrent ready' }
      )
      await entityService.setPlaybackProgress({ kind: 'torrent', infoHash: entityHash, fileIndex: 0 }, 45, 120)
      await entityService.downloadWithSubtitle(
        { kind: 'torrent', infoHash: entityHash, fileIndex: 0 },
        { vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nEpisode subtitle\n', language: 'en' }
      )
      const entry = await waitFor(
        () => entityService.state.library.find((item) => item.infoHash === entityHash),
        { label: 'library entry' }
      )
      assert.equal(entry.entityId, 'tt1234567')
      assert.equal(entry.entityType, 'series')
      assert.equal(entry.entityTitle, 'Test Show')
      assert.equal(entry.posterUrl, posterUrl)
      assert.equal(entry.season, 1)
      assert.equal(entry.episode, 2)
      assert.equal(entry.fileName, 'Test Show S01E02.mp4', 'episode should be renamed')
      assert.equal(entry.progress, 45, 'download should inherit stream progress')
      assert.equal(entry.duration, 120)
      assert.ok(entry.lastPlayedAt)
      assert.equal(entityService.state.streamProgress[`${entityHash}:0`], undefined, 'stream progress should move to the Library entry')
      assert.ok(fs.existsSync(path.join(entityDownloadDir, 'Test Show S01E02.mp4')), 'renamed file should exist')
      assert.ok(fs.existsSync(path.join(entityDownloadDir, 'Test Show S01E02.en.vtt')), 'subtitle sidecar should be renamed with the episode')
      assert.equal(fs.existsSync(path.join(entityDownloadDir, 'Show.S01E02.en.vtt')), false, 'old subtitle name should be gone')
      assert.equal(entityService._normalizeEntity({ id: 'tt1234567', poster: 'https://evil.example/poster.jpg' }).poster, null, 'untrusted poster hosts should be dropped')
      assert.equal(entityService._normalizeEntity({ id: 'tt1234567', poster: posterUrl }).poster, posterUrl)
      assert.ok(entry.posterPath, 'poster should be cached')
      assert.ok(fs.existsSync(path.join(entityDownloadDir, entry.posterPath)), 'cached poster should exist')

      const snapshotEntry = entityService.getSnapshot().library.find((item) => item.id === entry.id)
      assert.match(snapshotEntry.posterUrl, /\/poster\//, 'snapshot should point at the cached poster')

      // Anime-style numbering ("Show - 05") is parsed as season 1.
      const animeSeed = await seedExtra('[Group] Anime - 05.mp4')
      const animeHash = String(animeSeed.infoHash).toLowerCase()
      await entityService.addMagnet(animeSeed.magnetURI, {
        entity: { id: 'tt7654321', type: 'series', title: 'Test Anime', poster: null }
      })
      await waitFor(
        () => entityService.getSnapshot().torrents.find((torrent) => torrent.infoHash === animeHash)?.ready,
        { label: 'anime torrent ready' }
      )
      await entityService.downloadFiles(animeHash, [0])
      const animeEntry = await waitFor(
        () => entityService.state.library.find((item) => item.infoHash === animeHash),
        { label: 'anime library entry' }
      )
      assert.equal(animeEntry.season, 1)
      assert.equal(animeEntry.episode, 5)
      assert.equal(animeEntry.fileName, 'Test Anime S01E05.mp4')
      assert.ok(fs.existsSync(path.join(entityDownloadDir, 'Test Anime S01E05.mp4')))
    } finally {
      await entityService.destroy()
    }
    console.log('ok  library entity metadata')

    // 13. Local videos can be added to the Library and played with subtitles.
    const localDataDir = path.join(tmpRoot, 'local-data')
    const localDownloadDir = path.join(tmpRoot, 'local-downloads')
    const externalDir = path.join(tmpRoot, 'external')
    await fsp.mkdir(externalDir, { recursive: true })
    const externalVideo = path.join(externalDir, 'My Local Movie.mkv')
    await fsp.copyFile(samplePath, externalVideo)
    await fsp.writeFile(path.join(externalDir, 'My Local Movie.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nLocal subtitle\n')
    await fsp.writeFile(path.join(externalDir, 'note.txt'), 'not a video')
    const localService = new TorrentService({ dataDir: localDataDir, downloadDir: localDownloadDir, appVersion: 'test' })
    await localService.init()
    try {
      await assert.rejects(() => localService.addLocalVideo('relative.mkv'), /from this computer/i)
      await assert.rejects(() => localService.addLocalVideo(path.join(externalDir, 'note.txt')), /not a supported video/i)
      const added = await localService.addLocalVideo(externalVideo)
      assert.equal(added.existing, false)
      assert.match(added.id, /^local:/)
      const entry = localService.state.library.find((item) => item.id === added.id)
      assert.equal(entry.source, 'local')
      assert.equal(entry.localPath, await fsp.realpath(externalVideo))
      assert.equal(entry.relativePath, '')
      assert.equal(localService.getLibraryItemPath(added.id), await fsp.realpath(externalVideo))
      localService._pruneLibrary()
      assert.ok(localService.state.library.some((item) => item.id === added.id), 'existing local video should survive pruning')
      const snap = localService.getSnapshot().library.find((item) => item.id === added.id)
      assert.equal(snap.exists, true)
      assert.equal(snap.canPlay, true)
      assert.match(snap.url, /\/local\//)
      const info = await localService.getLibraryMediaInfo(added.id)
      assert.ok(info.duration > 0)
      const tracks = await localService.listSubtitles({ kind: 'library', id: added.id })
      const sidecar = tracks.find((track) => track.id === 'sidecar:My Local Movie.en.srt')
      assert.ok(sidecar, 'sidecar subtitle next to the local video should be listed')
      const loaded = await localService.loadSubtitle({ kind: 'library', id: added.id }, sidecar.id)
      assert.match(loaded.vtt, /Local subtitle/)
      const savedSub = await localService.downloadWithSubtitle(
        { kind: 'library', id: added.id },
        { vtt: 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSaved subtitle\n', language: 'fr' }
      )
      assert.equal(path.dirname(savedSub.subtitlePath), externalDir)
      assert.ok(fs.existsSync(savedSub.subtitlePath))
      await localService.setPlaybackProgress({ kind: 'library', id: added.id }, 30, 120)
      assert.equal(localService.getSnapshot().library.find((item) => item.id === added.id).progress, 30)
      const again = await localService.addLocalVideo(externalVideo)
      assert.equal(again.existing, true)
      assert.equal(again.id, added.id)
      const removed = await localService.deleteLibraryItem(added.id)
      assert.equal(removed.deletedFile, false)
      assert.equal(fs.existsSync(externalVideo), true, 'removing a local video must keep the original file')
      assert.equal(fs.existsSync(path.join(externalDir, 'My Local Movie.en.srt')), true, 'removing a local video must keep its sidecar subtitle')
      assert.equal(fs.existsSync(savedSub.subtitlePath), true, 'removing a local video must keep saved subtitles')
      assert.equal(localService.state.library.some((item) => item.id === added.id), false)
    } finally {
      await localService.destroy()
    }
    console.log('ok  local video library')

    // 12. Saved titles: watchlist and favorites persist and validate input.
    const savedDataDir = path.join(tmpRoot, 'saved-data')
    const savedDownloadDir = path.join(tmpRoot, 'saved-downloads')
    const savedService = new TorrentService({ dataDir: savedDataDir, downloadDir: savedDownloadDir, appVersion: 'test' })
    await savedService.init()
    try {
      const movie = { id: 'tt1234567', mediaType: 'movie', title: 'Saved Movie', year: '2020', poster: 'https://images.metahub.space/poster/medium/abc.jpg' }
      const added = await savedService.toggleSavedTitle(movie, 'watchlist')
      assert.equal(added.savedTitles.length, 1)
      assert.equal(added.savedTitles[0].watchlist, true)
      assert.equal(added.savedTitles[0].favorite, false)
      assert.equal(savedService.getSnapshot().savedTitles.length, 1)
      await savedService.toggleSavedTitle(movie, 'favorite')
      assert.equal(savedService.getSnapshot().savedTitles[0].favorite, true)
      assert.equal(savedService.getSnapshot().savedTitles[0].watchlist, true)
      await savedService.toggleSavedTitle(movie, 'watchlist')
      assert.equal(savedService.getSnapshot().savedTitles[0].watchlist, false)
      assert.equal(savedService.getSnapshot().savedTitles[0].favorite, true)
      const anime = { id: '21', mediaType: 'anime', title: 'Saved Anime', year: '1999', poster: 'https://s4.anilist.co/file/anilistcdn/abc.jpg' }
      await savedService.toggleSavedTitle(anime, 'watchlist')
      assert.equal(savedService.getSnapshot().savedTitles.length, 2)
      const temp = { id: 'tt9999999', mediaType: 'series', title: 'Temp Show' }
      await savedService.toggleSavedTitle(temp, 'watchlist')
      assert.equal(savedService.getSnapshot().savedTitles.length, 3)
      await savedService.toggleSavedTitle(temp, 'watchlist')
      assert.equal(savedService.getSnapshot().savedTitles.length, 2, 'removing the last list removes the saved title')
      const badPoster = await savedService.toggleSavedTitle({ ...movie, id: 'tt7654321', poster: 'https://evil.example/p.jpg' }, 'watchlist')
      assert.equal(badPoster.savedTitles.find((entry) => entry.id === 'tt7654321').poster, null)
      await assert.rejects(() => savedService.toggleSavedTitle({ id: 'bad', mediaType: 'movie', title: 'Bad' }, 'watchlist'), /cannot be saved/)
      await assert.rejects(() => savedService.toggleSavedTitle(movie, 'later'), /Unknown saved list/)
    } finally {
      await savedService.destroy()
    }
    const reloadedSaved = new TorrentService({ dataDir: savedDataDir, downloadDir: savedDownloadDir, appVersion: 'test' })
    await reloadedSaved.init()
    try {
      const saved = reloadedSaved.getSnapshot().savedTitles
      assert.equal(saved.length, 3)
      const movieEntry = saved.find((entry) => entry.id === 'tt1234567')
      assert.equal(movieEntry.favorite, true)
      assert.equal(movieEntry.watchlist, false)
      assert.equal(saved.find((entry) => entry.id === '21').mediaType, 'anime')
      assert.equal(saved.find((entry) => entry.id === 'tt7654321').poster, null)
    } finally {
      await reloadedSaved.destroy()
    }
    console.log('ok  saved titles')

    // 13. Large torrent snapshots cap files and fetch the full list on demand.
    const fakeFiles = Array.from({ length: 600 }, (_, index) => ({
      name: `file-${index}.mp4`,
      path: `file-${index}.mp4`,
      length: 100,
      type: 'video/mp4',
      done: index === 550,
      downloaded: index === 550 ? 100 : 0
    }))
    const fakeSession = {
      infoHash: 'fakesnapshot',
      name: 'Fake snapshot',
      status: 'ready',
      ready: true,
      addedAt: new Date().toISOString(),
      torrent: { ready: true, destroyed: false, length: 60000, numPeers: 1, downloadSpeed: 0, files: fakeFiles },
      download: { status: 'downloading', fileIndices: [550], startedAt: new Date().toISOString(), filesMeta: [] }
    }
    const snapshotService = new TorrentService({
      dataDir: path.join(tmpRoot, 'snapshot-data'),
      downloadDir: path.join(tmpRoot, 'snapshot-downloads'),
      appVersion: 'test'
    })
    const capped = snapshotService._sessionSnapshot(fakeSession)
    assert.equal(capped.files.length, 500, 'snapshot files are capped')
    assert.equal(capped.filesTotal, 600)
    assert.equal(capped.filesTruncated, true)
    assert.equal(capped.download.downloadedBytes, 100, 'download progress counts selected files beyond the snapshot cap')
    snapshotService.sessions.set('fakesnapshot', fakeSession)
    try {
      const full = snapshotService.getTorrentFiles('fakesnapshot')
      assert.equal(full.files.length, 600, 'full file list is available on demand')
      assert.equal(full.filesTruncated, false)
    } finally {
      snapshotService.sessions.delete('fakesnapshot')
    }
    console.log('ok  large torrent snapshot cap')

    // 13. A torrent nobody answers for errors instead of loading forever.
    const timeoutService = new TorrentService({ dataDir, downloadDir, appVersion: 'test', metadataTimeoutMs: 800 })
    await timeoutService.init()
    try {
      const bogusHash = 'a'.repeat(40)
      await timeoutService.addMagnet(`magnet:?xt=urn:btih:${bogusHash}&dn=nobody-answers`)
      const errored = await waitFor(
        () => timeoutService.getSnapshot().torrents.find((torrent) => torrent.infoHash === bogusHash && torrent.status === 'error'),
        { label: 'metadata timeout' }
      )
      assert.match(errored.error, /No peers sent/)
    } finally {
      await timeoutService.destroy()
    }
    console.log('ok  metadata timeout')
  } finally {
    if (service) await service.destroy().catch(() => {})
    if (seeder) await destroyClient(seeder)
    if (tracker) await new Promise((resolve) => tracker.close(resolve))
    await fsp.rm(tmpRoot, { recursive: true, force: true })
  }

  console.log('smoke test passed')
}

// Safety net: never hang forever if a socket or child process is left open.
setTimeout(() => {
  console.error('smoke test timed out')
  process.exit(2)
}, 60000).unref()

assertRangeParsing()
main().then(() => {
  // Some WebTorrent/tracker handles can outlive the test; exit explicitly so
  // a passing run cannot be killed by the watchdog below.
  process.exit(0)
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
