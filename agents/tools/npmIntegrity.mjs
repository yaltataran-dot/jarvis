import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'

// SHA-256 of the npm registry signing public key (DER SubjectPublicKeyInfo).
// A key rotation requires review. Neither the repository nor the proof file
// can supply a replacement trust anchor.
const fingerprint = 'fb190a462123443500cbcdb6519623e7179e9f38d84ad4e9362b72d2b68b62c1'

// Historical registry key expired in January 2025. Pin only these reviewed
// SHA-256(name@version:integrity) values after offline signature verification.
// Never accept arbitrary signatures from the retired key.
const archived = new Map([
  ['matcher@4.0.0', '1c2dc295b40ac68e8342f2e8e5c561079908635f03732f27846ff74219b3c981'],
  ['serialize-error@8.1.0', 'a7500b4a41c25f2dd047281356f1d055ecd50be6fd39da361676686f12b7ce21'],
  ['type-fest@0.20.2', '92767aee8dd074a4cbc70cd6c80353b94c7cbce95d6b67221bb2cf5cd2d72948'],
])

export function verifiedIntegrityLines(path, value, file = process.env.JARVIS_GITHUB_NPM_PROOFS) {
  const valid = new Set()
  if (!file || path !== 'package-lock.json') return valid
  try {
    const lock = JSON.parse(value)
    // Reject duplicate keys, alternative escapes and ambiguous line locations.
    const normalized = value.replaceAll('\r\n', '\n')
    if (lock.lockfileVersion !== 3 || JSON.stringify(lock, null, 2) + '\n' !== normalized) return valid
    const { spki, signatures } = JSON.parse(readFileSync(file, 'utf8'))
    const key = Buffer.from(spki, 'base64')
    if (createHash('sha256').update(key).digest('hex') !== fingerprint) return valid
    const publicKey = createPublicKey({ key, type: 'spki', format: 'der' })
    let pkg, packages = false
    for (const [index, line] of normalized.split('\n').entries()) {
      if (line === '  "packages": {') packages = true
      if (/^  }/.test(line)) packages = false
      if (!packages) continue
      if (/^    "[^"]+": \{$/.test(line)) pkg = JSON.parse(line.slice(4, -3))
      if (line.startsWith('    }')) pkg = null
      if (!pkg || !/^      "integrity": "sha512-[A-Za-z0-9+/]{86}==",?$/.test(line)) continue
      const record = lock.packages[pkg]
      if (!record || line.split('"')[3] !== record.integrity) continue
      const { version, integrity, resolved } = record
      const name = pkg.split('node_modules/').at(-1)
      if (!pkg.startsWith('node_modules/') || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) ||
          typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ||
          resolved !== 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz') continue
      const id = name + '@' + version
      if (archived.has(id)) {
        if (createHash('sha256').update(id + ':' + integrity).digest('hex') === archived.get(id)) valid.add(index)
        continue
      }
      if (!Object.hasOwn(signatures, id)) continue
      if (verify('sha256', Buffer.from(id + ':' + integrity), publicKey, Buffer.from(signatures[id], 'base64'))) valid.add(index)
    }
  } catch {
    return new Set()
  }
  return valid
}
