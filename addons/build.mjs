import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const source = join(root, 'subtitle-translate')
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'))
const code = readFileSync(join(source, 'main.js'), 'utf8')
const outDir = join(root, 'dist')
mkdirSync(outDir, { recursive: true })
const outFile = join(outDir, `${manifest.id}.streami-addon`)
writeFileSync(outFile, JSON.stringify({ ...manifest, code }, null, 2))
console.log(`Built ${outFile}`)
