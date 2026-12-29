(() => {
  const DEFAULT_TARGET = 'my'
  const DEFAULT_SOURCE = 'auto'
  const MAX_BATCH = 24
  const MAX_CHARS = 3500
  const MAX_CACHE = 5000
  const cache = new Map()

  function readSettings (context) {
    const settings = context && typeof context === 'object' && context.settings && typeof context.settings === 'object' ? context.settings : {}
    const target = typeof settings.targetLanguage === 'string' && settings.targetLanguage.trim() ? settings.targetLanguage.trim() : DEFAULT_TARGET
    const source = typeof settings.sourceLanguage === 'string' && settings.sourceLanguage.trim() ? settings.sourceLanguage.trim() : DEFAULT_SOURCE
    return { target, source }
  }

  function cacheKey (source, target, text) {
    return `${source}\u0000${target}\u0000${text}`
  }

  function remember (key, value) {
    if (cache.size >= MAX_CACHE) {
      const first = cache.keys().next().value
      if (first !== undefined) cache.delete(first)
    }
    cache.set(key, value)
  }

  async function translateBatch (texts, { source, target }) {
    const results = new Array(texts.length).fill('')
    const pending = []
    for (let index = 0; index < texts.length; index++) {
      const text = String(texts[index] || '').trim()
      if (!text) {
        results[index] = ''
        continue
      }
      const key = cacheKey(source, target, text)
      if (cache.has(key)) {
        results[index] = cache.get(key)
        continue
      }
      pending.push({ index, text, key })
    }

    for (let start = 0; start < pending.length; start += MAX_BATCH) {
      const batch = pending.slice(start, start + MAX_BATCH)
      let chunk = []
      let chars = 0

      const flush = async () => {
        if (!chunk.length) return
        const url = new URL('https://translate.googleapis.com/translate_a/t')
        url.searchParams.set('client', 'gtx')
        url.searchParams.set('sl', source)
        url.searchParams.set('tl', target)
        for (const item of chunk) url.searchParams.append('q', item.text)
        const response = await streamiAddon.fetch(url.toString(), { method: 'GET' })
        if (!response.ok) throw new Error(`Google Translate answered with HTTP ${response.status}.`)
        const data = JSON.parse(await response.text())
        if (!Array.isArray(data)) throw new Error('Google Translate sent an unexpected response.')
        for (let index = 0; index < chunk.length; index++) {
          const raw = data[index]
          const translated = Array.isArray(raw) ? raw[0] : raw
          const value = typeof translated === 'string' ? translated : ''
          results[chunk[index].index] = value
          if (value) remember(chunk[index].key, value)
        }
        chunk = []
        chars = 0
      }

      for (const item of batch) {
        if (chunk.length && chars + item.text.length > MAX_CHARS) await flush()
        chunk.push(item)
        chars += item.text.length
      }
      await flush()
    }

    return results
  }

  streamiAddon.onTransform(async (cues, context) => {
    const settings = readSettings(context)
    const texts = cues.map((cue) => cue.text)
    const translated = await translateBatch(texts, settings)
    return cues.map((cue, index) => ({
      index: cue.index,
      text: translated[index] || cue.text
    }))
  })
})()
