export function extractMagnetUrl (value) {
  if (typeof value !== 'string') return null
  const match = /magnet:\?[^\s"'<>]+/i.exec(value)
  return match ? match[0] : null
}

export function collectMagnetUrls (argv) {
  const magnets = []
  for (const arg of argv || []) {
    const magnet = extractMagnetUrl(arg)
    if (magnet && !magnets.includes(magnet)) magnets.push(magnet)
  }
  return magnets
}
