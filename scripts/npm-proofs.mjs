// Build an offline index of registry signatures from an operator's npm cache.
// Only absolute paths to a trusted npm installation and cache are accepted.
// The scanner checks each signature and pins the public key independently.
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const [npmDir, cache, keysFile, ...locks] = process.argv.slice(2)
if (!npmDir || !cache || !keysFile || !locks.length || !isAbsolute(npmDir) || !isAbsolute(cache))
  throw new Error('Expected npm directory, _cacache directory, registry keys JSON and one or more lockfiles')
const cacache = createRequire(join(npmDir, 'package.json'))('cacache')
const keys = JSON.parse(readFileSync(keysFile, 'utf8')).keys
const signatures = Object.create(null)
const records = new Map()
for (const lock of locks) {
  for (const [path, { version }] of Object.entries(JSON.parse(readFileSync(lock, 'utf8')).packages)) {
    if (!path) continue
    const name = path.split('node_modules/').at(-1)
    records.set(name + '@' + version, { name, version })
  }
}
const { createHash } = await import('node:crypto')
const pinned = keys.find(k => createHash('sha256').update(Buffer.from(k.key, 'base64')).digest('hex') ===
  'fb190a462123443500cbcdb6519623e7179e9f38d84ad4e9362b72d2b68b62c1')
if (!pinned) throw new Error('Trusted registry key unavailable')
for (const [id, { name, version }] of records) {
  const request = 'make-fetch-happen:request-cache:https://registry.npmjs.org/' + name.replace('/', '%2f')
  try {
    const data = (await cacache.get(cache, request)).data
    const entry = JSON.parse(data).versions?.[version]?.dist?.signatures?.find(s => s.keyid === pinned.keyid)
    if (entry) signatures[id] = entry.sig
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}
console.error('Cached signatures:', Object.keys(signatures).length, 'of', records.size)
console.log(JSON.stringify({ spki: pinned.key, signatures }))
