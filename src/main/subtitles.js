// Subtitle helpers: file detection, language hints, and format sniffing.

export const SUBTITLE_EXTENSIONS = new Set(['srt', 'vtt', 'ass', 'ssa'])

const LANGUAGE_NAMES = {
  en: 'English',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  it: 'Italian',
  pt: 'Portuguese',
  ru: 'Russian',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  ar: 'Arabic',
  hi: 'Hindi',
  tr: 'Turkish',
  nl: 'Dutch',
  pl: 'Polish',
  sv: 'Swedish',
  da: 'Danish',
  no: 'Norwegian',
  fi: 'Finnish',
  cs: 'Czech',
  el: 'Greek',
  he: 'Hebrew',
  uk: 'Ukrainian',
  vi: 'Vietnamese',
  id: 'Indonesian',
  ms: 'Malay',
  th: 'Thai'
}

const LANGUAGE_ALIASES = {
  eng: 'en',
  fre: 'fr',
  fra: 'fr',
  ger: 'de',
  deu: 'de',
  spa: 'es',
  ita: 'it',
  por: 'pt',
  rus: 'ru',
  jpn: 'ja',
  kor: 'ko',
  chi: 'zh',
  zho: 'zh',
  ara: 'ar',
  hin: 'hi',
  tur: 'tr',
  dut: 'nl',
  nld: 'nl',
  pol: 'pl',
  swe: 'sv',
  dan: 'da',
  nor: 'no',
  fin: 'fi',
  cze: 'cs',
  ces: 'cs',
  gre: 'el',
  ell: 'el',
  heb: 'he',
  ukr: 'uk',
  vie: 'vi',
  ind: 'id',
  may: 'ms',
  tha: 'th'
}

export function extensionOf (name) {
  const match = /\.([a-z0-9]{1,8})$/i.exec(String(name || ''))
  return match ? match[1].toLowerCase() : ''
}

export function isSubtitleFile (name) {
  return SUBTITLE_EXTENSIONS.has(extensionOf(name))
}

export function normalizeLanguage (code) {
  const raw = String(code || '').toLowerCase().trim()
  if (!raw) return null
  if (LANGUAGE_ALIASES[raw]) return LANGUAGE_ALIASES[raw]
  if (raw.length === 2 && LANGUAGE_NAMES[raw]) return raw
  return null
}

export function languageLabel (code) {
  const normalized = normalizeLanguage(code)
  if (!normalized) return null
  return LANGUAGE_NAMES[normalized] || normalized
}

/**
 * Guess a language from a file name like "Movie.English.srt" or
 * "Movie.eng.srt". Only known language tokens match, so words like
 * "the" or "web" are never treated as languages.
 */
export function languageFromName (name) {
  const base = String(name || '').toLowerCase()
  for (const [alias, code] of Object.entries(LANGUAGE_ALIASES)) {
    if (new RegExp(`(^|[^a-z])${alias}([^a-z]|$)`).test(base)) {
      return { code, label: LANGUAGE_NAMES[code] || code }
    }
  }
  for (const code of Object.keys(LANGUAGE_NAMES)) {
    if (new RegExp(`(^|[^a-z])${code}([^a-z]|$)`).test(base)) {
      return { code, label: LANGUAGE_NAMES[code] }
    }
  }
  return null
}

export function detectSubtitleFormat (name, text) {
  const ext = extensionOf(name)
  const body = String(text || '')
  if (ext === 'vtt' || /^\s*WEBVTT/.test(body)) return 'vtt'
  if (ext === 'ass' || ext === 'ssa' || /\[Script Info\]/i.test(body)) return 'ass'
  if (ext === 'srt') return 'srt'
  if (/\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(body)) return 'srt'
  return 'srt'
}

/**
 * Decode subtitle bytes to text. Handles UTF-8/UTF-16 BOMs and falls back to
 * Windows-1252 for legacy SRT files that are not valid UTF-8.
 */
export function decodeSubtitleText (buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  let text
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    text = bytes.subarray(3).toString('utf8')
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = bytes.subarray(2).toString('utf16le')
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = Buffer.from(bytes.subarray(2))
    for (let index = 0; index + 1 < swapped.length; index += 2) {
      const byte = swapped[index]
      swapped[index] = swapped[index + 1]
      swapped[index + 1] = byte
    }
    text = swapped.toString('utf16le')
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      try {
        text = new TextDecoder('windows-1252').decode(bytes)
      } catch {
        text = bytes.toString('latin1')
      }
    }
  }
  return text.replace(/^\uFEFF/, '')
}
