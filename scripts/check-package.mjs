// Fails when the packaged app is missing its own code. electron-builder reports success, and the
// signature is valid, even if the archive it packed is empty; such an app quits as soon as it opens.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

const asar = createRequire(createRequire(import.meta.url).resolve('app-builder-lib'))('@electron/asar')
const resources = process.argv[2] ?? 'dist/mac-universal/Underleaf.app/Contents/Resources'
const archive = `${resources}/app.asar`

const packed = new Set(asar.listPackage(archive, { isPack: false }))
const missing = ['/package.json', '/out/main/index.js', '/out/preload/index.js', '/out/renderer/index.html'].filter((file) => !packed.has(file))
missing.push(...['bin/texlab', 'bin/underleaf-spell'].filter((file) => !existsSync(`${resources}/${file}`)))

if (missing.length) {
  console.error(`The packaged app is incomplete (${packed.size} files in app.asar). Missing: ${missing.join(', ')}`)
  process.exit(1)
}
console.log(`Packaged app is complete: ${packed.size} files in app.asar`)
