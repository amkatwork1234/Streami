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
    console.log('ok  subtitle conversion')

    // 8. Embedded + sidecar subtitles for a Library file.
    const libraryFileName = 'subs-test.mkv'
    const libraryVideo = path.join(downloadDir, libraryFileName)
    const embeddedSrt = path.join(tmpRoot, 'embedded.srt')
    await fsp.writeFile(embeddedSrt, '1\n00:00:01,000 --> 00:00:02,500\nHello embedded\n')
    const mux = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', samplePath, '-i', embeddedSrt,
      '-map', '0', '-map', '1', '-c', 'copy', '-c:s', 'srt', libraryVideo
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
    assert.ok(sidecar, 'sidecar subtitle should be listed')
    const embeddedText = await service.loadSubtitle({ kind: 'library', id: libraryId }, embedded.id)
    assert.match(embeddedText.vtt, /Hello embedded/)
    const sidecarText = await service.loadSubtitle({ kind: 'library', id: libraryId }, sidecar.id)
    assert.match(sidecarText.vtt, /Hello sidecar/)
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
    const videoCache = service._transcodeCachePath(hevcEntry, true)
    await waitFor(() => fs.existsSync(videoCache), { label: 'video conversion cache' })
    const cachedRange = await fetch(hevcEntry.url, { headers: { Range: 'bytes=0-1023' } })
    assert.equal(cachedRange.status, 206)
    await cachedRange.arrayBuffer()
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
    console.log('ok  cache info and clear')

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
            { url: 'https://subs5.strem.io/x/file/2', lang: 'eng', subtitleFileName: 'Inception.2010.1080p.BluRay.x264-GROUP.srt', movieReleaseName: 'Inception.2010.1080p.BluRay.x264-GROUP' }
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
      assert.equal(search.tracks.length, 2)
      assert.match(search.tracks[0].label, /English/)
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

    // Catalog requests carry the genre extra in the right order.
    const requestedUrls = []
    const catalogService = createCatalogService({
      fetchImpl: async (url) => {
        requestedUrls.push(url)
        return {
          ok: true,
          status: 200,
          json: async () => ({ metas: [{ imdb_id: 'tt0111161', name: 'The Shawshank Redemption', type: 'movie', releaseInfo: '1994' }] })
        }
      }
    })
    const byGenre = await catalogService.fetchCatalog('movie', 'top', 'Action')
    assert.equal(byGenre.length, 1)
    assert.match(requestedUrls.at(-1), /\/catalog\/movie\/top\/genre=Action\.json$/)
    await catalogService.searchCatalog('series', 'breaking bad', 'Drama')
    assert.match(requestedUrls.at(-1), /\/catalog\/series\/top\/genre=Drama&search=breaking%20bad\.json$/)
    await assert.rejects(() => catalogService.fetchCatalog('movie', 'top', 'bad/genre'), /not valid/)
    console.log('ok  catalog genre extras')

    // Anime discovery maps AniList entries onto IMDb ids.
    const animeService = createAnimeService({
      fetchImpl: async (url, init) => {
        if (url === 'https://graphql.anilist.co') {
          const body = JSON.parse(init.body)
          if (body.query.includes('Page')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                data: {
                  Page: {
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
    const hashA = String(queuedA.infoHash).toLowerCase()
    const hashB = String(queuedB.infoHash).toLowerCase()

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
      await waitFor(
        () => queueService.getSnapshot().torrents.filter((torrent) => torrent.ready).length === 2,
        { label: 'queue torrents ready' }
      )

      // Stop uploading so downloads cannot complete mid-test.
      queuedA.pause()
      queuedB.pause()

      const findDownload = (hash) => queueService.getSnapshot().torrents.find((torrent) => torrent.infoHash === hash)?.download

      await queueService.downloadFiles(hashA, [0])
      assert.equal(findDownload(hashA)?.status, 'downloading')

      await queueService.downloadFiles(hashB, [0])
      assert.equal(findDownload(hashB)?.status, 'queued')
      assert.equal(findDownload(hashB)?.queuePosition, 1)

      await queueService.pauseDownload(hashA)
      assert.equal(findDownload(hashB)?.status, 'downloading', 'pausing the active download should start the next')

      await queueService.resumeDownload(hashA)
      assert.equal(findDownload(hashA)?.status, 'queued', 'the concurrency limit must hold')

      await queueService.removeTorrent(hashB)
      assert.equal(findDownload(hashA)?.status, 'downloading', 'cancelling the active download should start the queued one')
    } finally {
      await queueService.destroy()
    }
    console.log('ok  download queue')

    // 12. Catalog metadata is kept with downloaded files.
    const entityDataDir = path.join(tmpRoot, 'entity-data')
    const entityDownloadDir = path.join(tmpRoot, 'entity-downloads')
    const posterUrl = 'https://images.example.com/poster.jpg'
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
      await entityService.downloadFiles(entityHash, [0])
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
      assert.ok(fs.existsSync(path.join(entityDownloadDir, 'Test Show S01E02.mp4')), 'renamed file should exist')
      assert.ok(entry.posterPath, 'poster should be cached')
      assert.ok(fs.existsSync(path.join(entityDownloadDir, entry.posterPath)), 'cached poster should exist')

      const snapshotEntry = entityService.getSnapshot().library.find((item) => item.id === entry.id)
      assert.match(snapshotEntry.posterUrl, /\/poster\//, 'snapshot should point at the cached poster')
    } finally {
      await entityService.destroy()
    }
    console.log('ok  library entity metadata')

    // 12. A torrent nobody answers for errors instead of loading forever.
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
