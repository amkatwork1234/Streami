import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

function option (name, fallback = '') {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}

const tag = option('--tag')
const dir = path.resolve(option('--dir', 'dist'))
const repo = process.env.GITHUB_REPOSITORY || 'amkatwork1234/Streami'

if (!tag) {
  console.error('Usage: node scripts/generate-update-manifest.mjs --tag v0.1.0 --dir dist')
  process.exit(1)
}

const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = packageJson.version
if (tag.replace(/^v/, '') !== version) {
  console.error(`Release tag ${tag} does not match app version ${version}.`)
  process.exit(1)
}

const baseUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`

function platformEntry (artifactName, signatureName) {
  const artifactPath = path.join(dir, artifactName)
  const signaturePath = path.join(dir, signatureName)
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Missing updater artifact: ${artifactName}`)
  }
  if (!fs.existsSync(signaturePath)) {
    throw new Error(`Missing updater signature: ${signatureName}`)
  }
  const signature = fs.readFileSync(signaturePath, 'utf8').trim()
  if (!signature) {
    throw new Error(`Updater signature is empty: ${signatureName}`)
  }
  return {
    signature,
    url: `${baseUrl}/${encodeURIComponent(artifactName)}`,
  }
}

try {
  const linuxArtifact = `Streami-${tag}-linux-x86_64.AppImage`
  const linuxArchive = `${linuxArtifact}.tar.gz`
  let linux
  if (fs.existsSync(path.join(dir, `${linuxArtifact}.sig`))) {
    linux = platformEntry(linuxArtifact, `${linuxArtifact}.sig`)
  } else if (fs.existsSync(path.join(dir, `${linuxArchive}.sig`))) {
    linux = platformEntry(linuxArchive, `${linuxArchive}.sig`)
  } else {
    throw new Error(`Missing updater signature for ${linuxArtifact}`)
  }

  const windowsArtifact = `Streami-${tag}-windows-x64-setup.exe`
  const windows = platformEntry(windowsArtifact, `${windowsArtifact}.sig`)

  const macosArmArtifact = `Streami-${tag}-macos-aarch64.app.tar.gz`
  const macosArm = platformEntry(macosArmArtifact, `${macosArmArtifact}.sig`)
  const macosIntelArtifact = `Streami-${tag}-macos-x86_64.app.tar.gz`
  const macosIntel = platformEntry(macosIntelArtifact, `${macosIntelArtifact}.sig`)

  const manifest = {
    version,
    notes: process.env.RELEASE_NOTES || `See the Streami ${tag} release page for details.`,
    pub_date: new Date().toISOString(),
    platforms: {
      'linux-x86_64': linux,
      'windows-x86_64': windows,
      'darwin-aarch64': macosArm,
      'darwin-x86_64': macosIntel,
    },
  }
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`Wrote ${path.join(dir, 'latest.json')} for ${version}`)
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
