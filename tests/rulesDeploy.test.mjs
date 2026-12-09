import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

test('install.sh publish passes only a private, bounded snapshot to the publisher', (t) => {
  const root = mkdtempSync(join(process.cwd(), '.rules-deploy-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const live = join(root, 'etc/rules-live')
  const output = join(root, 'var/lib/rules-signer/output')
  const scripts = join(root, 'usr/local/lib/rules-tools/scripts')
  for (const dir of [live, output, scripts]) mkdirSync(dir, { recursive: true })
  const signed = join(output, 'signed.json')
  const target = join(live, 'target.json')
  const manifest = join(live, 'manifest.json')
  writeFileSync(target, 'original')
  writeFileSync(join(scripts, 'rules.mjs'), `
    import assert from 'node:assert/strict'
    import { readFileSync, statSync, writeFileSync } from 'node:fs'
    import { dirname } from 'node:path'
    const option = (name) => process.argv[process.argv.indexOf(name) + 1]
    const candidate = option('--input')
    assert.equal(dirname(dirname(candidate)), dirname(option('--out')))
    assert.equal(statSync(dirname(candidate)).mode & 0o777, 0o700)
    assert.equal(statSync(dirname(candidate)).uid, process.getuid())
    writeFileSync(${JSON.stringify(signed)}, 'changed after snapshot')
    writeFileSync(option('--out'), readFileSync(candidate))
  `)
  const publish = (...args) => {
    const log = join(root, 'publish.log')
    const stderr = openSync(log, 'w')
    try {
      const result = spawnSync('sh', ['deploy/rules/install.sh', ...args, 'publish'], {
        env: { ...process.env, JARVIS_RULES_ROOT: root }, stdio: ['ignore', 'ignore', stderr], timeout: 5000,
      })
      assert.ifError(result.error)
      return { status: result.status, stderr: readFileSync(log, 'utf8') }
    } finally {
      closeSync(stderr)
    }
  }
  assert.equal(publish().status, 0)
  symlinkSync(target, signed)
  assert.match(publish('--apply').stderr, /ELOOP/)
  rmSync(signed)
  mkdirSync(signed)
  assert.match(publish('--apply').stderr, /regular signer file/)
  rmSync(signed, { recursive: true })
  writeFileSync(signed, Buffer.alloc(1024 * 1024 + 1))
  assert.match(publish('--apply').stderr, /exceeds 1 MiB/)
  assert.deepEqual(readdirSync(live).sort(), ['.publish.lock', 'target.json'])

  const contents = Buffer.alloc(1024 * 1024, 65)
  writeFileSync(signed, contents)
  const result = publish('--apply')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(readFileSync(manifest), contents)
  assert.equal(readFileSync(signed, 'utf8'), 'changed after snapshot')
  assert.deepEqual(readdirSync(live).sort(), ['.publish.lock', 'manifest.json', 'target.json'])
})
