#!/usr/bin/env node
import { generateKeyPairSync } from 'node:crypto'
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { atomicWrite, canonicalJSON, checkHistory, fingerprint, readFloor, rebuildManifest, signManifest, verifyManifest } from '../bridge/ruleManifest.mjs'

const options = Object.fromEntries(['db', 'input', 'out', 'key', 'pub', 'previous', 'previous-pub', 'env', 'fingerprint', 'floor'].map((name) => [name, { type: 'string' }]))
options['allow-empty'] = { type: 'boolean' }
const readJSON = (file) => JSON.parse(readFileSync(file, 'utf8'))
const encode = (value) => canonicalJSON(value) + '\n'

async function main() {
  const { positionals: [command, ...extra], values } = parseArgs({ options, allowPositionals: true })
  const environment = values.env ?? process.env.JARVIS_RULES_ENV ?? 'jarvis'
  const need = (name) => {
    if (!values[name]) throw new Error(`--${name} is required`)
    return values[name]
  }
  const database = () => import('node:sqlite').then(({ DatabaseSync }) => new DatabaseSync(need('db'), { readOnly: command !== 'import' }))
  const output = (value) => {
    if (values.out) writeFileSync(values.out, encode(value), { mode: 0o600, flag: 'wx' })
    else process.stdout.write(encode(value))
  }
  const verified = (file, pub = need('pub')) => verifyManifest(readJSON(file), readFileSync(pub, 'utf8'), environment)
  const status = ({ seq, fingerprint }) => ({ seq, fingerprint })
  if (extra.length) throw new Error('unexpected arguments')
  switch (command) {
    case 'import': {
      const [{ createMandatoryRules }, { PROJECTS }, { inspect }] = await Promise.all([
        import('../bridge/mandatoryRules.mjs'), import('../bridge/knowledge.mjs'), import('../bridge/contentGuard.mjs'),
      ])
      // An import extends an existing knowledge DB. It does not initialize or migrate one.
      closeSync(openSync(need('db'), 'r'))
      const db = await database()
      try {
        const { rules } = readJSON(need('input'))
        const drafts = createMandatoryRules(db, { projects: PROJECTS, inspect }).importDrafts(rules)
        output({ drafts: drafts.filter((rule) => rule.status === 'draft').length, total: drafts.length })
      } finally {
        db.close()
      }
      break
    }
    case 'export':
    case 'sign': {
      const input = command === 'sign' ? readFileSync(need('input')) : null
      const requested = input ? JSON.parse(input) : null
      const release = requested ? fingerprint(requested) : need('fingerprint')
      const db = await database()
      try {
        db.exec('BEGIN')
        const approved = db.prepare('SELECT manifest FROM mandatory_release_approvals WHERE fingerprint = ?').get(release)
        if (!approved) throw new Error('manifest fingerprint is not owner-approved')
        const metadata = JSON.parse(approved.manifest)
        if (metadata.environment !== environment) throw new Error('wrong manifest environment')
        const active = db.prepare(`SELECT id, version, project, audience, priority, text, enforcement, sha256
          FROM mandatory_rules WHERE status = 'active'`).all()
        const manifest = rebuildManifest(metadata, active)
        if (fingerprint(manifest) !== release) throw new Error('active rules do not match approved manifest')
        if (command === 'export') {
          output(manifest)
          break
        }
        if (!input.equals(Buffer.from(encode(manifest)))) throw new Error('input bytes do not match rebuilt manifest')
        if (!manifest.rules.length && !values['allow-empty']) throw new Error('empty manifest requires --allow-empty')
        output(signManifest(manifest, readFileSync(need('key'))))
        if (values.out) console.log(encode({ event: 'signed', environment, seq: manifest.seq, fingerprint: release }).trim())
      } finally {
        db.close()
      }
      break
    }
    case 'snapshot': {
      const { backup } = await import('node:sqlite')
      const db = await database()
      try {
        await backup(db, need('out'))
      } finally {
        db.close()
      }
      break
    }
    case 'publish':
    case 'verify':
    case 'show': {
      const release = verified(need('input'))
      if (values.previous) {
        const previous = verified(values.previous, values['previous-pub'])
        checkHistory(release, { ...status(previous), environment })
      }
      if (command === 'publish') {
        if (process.getuid() !== 0) throw new Error('root required to publish a manifest floor')
        const floorFile = need('floor')
        const floor = readFloor(floorFile)
        if (floor) checkHistory(release, { ...floor, environment })
        if (!floor && !values.previous && release.seq !== 1) throw new Error('first publication must have sequence 1')
        // Advance the durable floor first so an interruption cannot reopen rollback.
        atomicWrite(floorFile, encode({ seq: release.seq, hash: release.fingerprint }), 0o644)
        atomicWrite(need('out'), readFileSync(need('input')), 0o644)
        console.log(encode(status(release)).trim())
      } else {
        output(status(release))
      }
      break
    }
    case 'keygen': {
      const keyFile = need('key')
      const pubFile = need('pub')
      const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      })
      writeFileSync(keyFile, privateKey, { mode: 0o400, flag: 'wx' })
      try {
        writeFileSync(pubFile, publicKey, { mode: 0o644, flag: 'wx' })
      } catch (err) {
        unlinkSync(keyFile)
        throw err
      }
      break
    }
    default:
      throw new Error('usage: rules.mjs import|export|sign|snapshot|publish|verify|show|keygen [--db file] [--input file] [--out file] [--key file] [--pub file] [--previous file] [--previous-pub file] [--env id] [--fingerprint hash] [--floor file] [--allow-empty]')
  }
}

main().catch((err) => {
  console.error(`[rules] ${err.message}`)
  process.exitCode = 1
})
