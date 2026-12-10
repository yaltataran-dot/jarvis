import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createRegistryStats } from '../registryStats.mjs'

const journal = 'registry-outcomes.jsonl'
const snapshot = 'registry-stats.json'
function directory(t) {
  const data = mkdtempSync(join(process.cwd(), '.registry-test-'))
  t.after(() => rmSync(data, { force: true, recursive: true }))
  return data
}
const event = { agent: 'codex', category: 'review', outcome: 'success', durationMs: 42, eventId: 'attempt-1' }

test('records once per event, including after reload', t => {
  const data = directory(t)
  const stats = createRegistryStats(data)
  assert.equal(stats.recordAttemptOutcome(event), true)
  assert.equal(stats.recordAttemptOutcome({ ...event, outcome: 'failure' }), false)
  const reloaded = createRegistryStats(data)
  assert.equal(reloaded.recordAttemptOutcome(event), false)
  const helper = reloaded.helperStats('codex')
  assert.deepEqual(helper.categories.review.success, { count: 1, timedCount: 1, totalDurationMs: 42 })
  assert.ok(Date.parse(helper.lastSuccess))
  assert.equal(helper.lastFailure, null)
})

test('checkpoints before rotation and replays the tail after the cursor', async t => {
  const data = directory(t)
  const settings = { rotateBytes: 300 }
  const stats = createRegistryStats(data, settings)
  for (let i = 0; i < 10; i++) {
    stats.recordAttemptOutcome({ ...event, eventId: String(i) })
    if (i === 4 || i === 9) await stats.flush()
  }
  const names = readdirSync(data).filter(name => name.startsWith(journal))
  assert.equal(names.length, 6)
  assert.ok(names.every(name => statSync(join(data, name)).size <= settings.rotateBytes))
  stats.recordAttemptOutcome({ ...event, eventId: 'tail' })
  appendFileSync(join(data, journal), '{"partial":')
  const recovered = createRegistryStats(data, settings)
  assert.equal(recovered.skippedLines, 1)
  assert.equal(recovered.helperStats('codex').categories.review.success.count, 11)
  assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: '5' }), false)
  assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: 'tail' }), false)
  assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: 'next' }), true)
  assert.equal(createRegistryStats(data, settings).helperStats('codex').categories.review.success.count, 12)
})

test('retains the last 20 whitelisted codes and stores only controlled metadata', async t => {
  const data = directory(t)
  const stats = createRegistryStats(data)
  const leaked = 'private token, prompt and answer'
  stats.recordAttemptOutcome({ ...event, outcome: 'failure', errorCode: 'failed' })
  for (let i = 0; i < 20; i++)
    stats.recordAttemptOutcome({ ...event, outcome: 'auth', eventId: leaked + i,
      errorCode: i === 19 ? 'unauthorized' : leaked, task: leaked, result: leaked, token: leaked })
  const helper = stats.helperStats('codex')
  assert.deepEqual(helper.recentErrors, [...Array(19).fill('other'), 'unauthorized'])
  assert.ok(Date.parse(helper.lastFailure))
  await stats.flush()
  for (const name of [journal, snapshot]) {
    const path = join(data, name)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.ok(!readFileSync(path, 'utf8').includes(leaked))
  }
})

test('coalesces checkpoints and bounds the dedup window across restart', async t => {
  const data = directory(t)
  const stats = createRegistryStats(data)
  stats.recordAttemptOutcome({ ...event, eventId: '0' })
  stats.recordAttemptOutcome({ ...event, eventId: '1' })
  const raw = readFileSync(join(data, journal), 'utf8')
  assert.equal(raw.trimEnd().split('\n').length, 2)
  assert.throws(() => readFileSync(join(data, snapshot)), { code: 'ENOENT' })
  await stats.flush()

  const template = JSON.parse(raw.split('\n')[0])
  const tail = Array.from({ length: 1999 }, (_, i) => ({
    ...template, seq: i + 3, eventId: createHash('sha256').update(String(i + 2)).digest('hex'),
  }))
  appendFileSync(join(data, journal), tail.map(entry => JSON.stringify(entry)).join('\n') + '\n')
  const recovered = createRegistryStats(data)
  await recovered.flush()
  assert.equal(Object.keys(JSON.parse(readFileSync(join(data, snapshot))).seen).length, 2000)
  const restored = createRegistryStats(data)
  assert.equal(restored.recordAttemptOutcome({ ...event, eventId: '1' }), false)
  assert.equal(restored.recordAttemptOutcome({ ...event, eventId: '0' }), true)
  assert.equal(restored.helperStats('codex').categories.review.success.count, 2002)
})

test('quarantines malformed or invalid snapshots and skips invalid journal lines', async t => {
  const data = directory(t)
  const stats = createRegistryStats(data)
  stats.recordAttemptOutcome(event)
  appendFileSync(join(data, journal), 'invalid\n{"seq":2}\n')
  stats.recordAttemptOutcome({ ...event, eventId: 'second' })
  await stats.flush()
  const path = join(data, snapshot)
  const original = JSON.parse(readFileSync(path))
  for (const invalid of ['{', JSON.stringify({
    ...original, helpers: { codex: { ...original.helpers.codex, recentErrors: ['private'] } },
  }), JSON.stringify({
    ...original, helpers: { codex: { ...original.helpers.codex, categories: { review: {
      success: { count: -1, timedCount: 0, totalDurationMs: 0 },
    } } } },
  })]) {
    writeFileSync(path, invalid)
    const recovered = createRegistryStats(data)
    assert.equal(recovered.skippedLines, 2)
    assert.equal(recovered.helperStats('codex').categories.review.success.count, 2)
    assert.equal(recovered.recordAttemptOutcome(event), false)
    await recovered.flush()
  }
  assert.equal(readdirSync(data).filter(name => name.startsWith(snapshot + '.corrupt-')).length, 3)
})

test('ignores an overstated or foreign snapshot and reconstructs dedup from rotated files', async t => {
  for (const patch of [{ cursor: 99 }, { epoch: randomUUID() }, {}]) {
    const data = directory(t)
    const stats = createRegistryStats(data, { rotateBytes: 350 })
    stats.recordAttemptOutcome(event)
    stats.recordAttemptOutcome({ ...event, eventId: 'second' })
    await stats.flush()

    const path = join(data, snapshot)
    const saved = JSON.parse(readFileSync(path))
    assert.equal(JSON.parse(readFileSync(join(data, journal + '.1'), 'utf8')).epoch, saved.epoch)
    const fakeId = createHash('sha256').update('fresh').digest('hex')
    const helpers = Object.keys(patch).length ? {} : saved.helpers
    writeFileSync(path, JSON.stringify({ ...saved, ...patch, helpers, seen: { [fakeId]: true } }))
    const recovered = createRegistryStats(data)
    assert.equal(recovered.helperStats('codex').categories.review.success.count, 2)
    assert.equal(recovered.recordAttemptOutcome(event), false)
    assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: 'second' }), false)
    assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: 'fresh' }), true)
    await recovered.flush()
  }
})

test('loads an archive without an active file and starts a fresh epoch if the entire journal is missing', async t => {
  const data = directory(t)
  const stats = createRegistryStats(data)
  stats.recordAttemptOutcome(event)
  await stats.flush()
  const path = join(data, journal)
  const oldEpoch = JSON.parse(readFileSync(path)).epoch
  renameSync(path, path + '.1')
  const archived = createRegistryStats(data)
  assert.equal(archived.helperStats('codex').categories.review.success.count, 1)
  assert.equal(archived.recordAttemptOutcome(event), false)
  rmSync(path + '.1')
  const recovered = createRegistryStats(data)
  assert.equal(recovered.helperStats('codex'), null)
  assert.equal(recovered.recordAttemptOutcome(event), true)
  const entry = JSON.parse(readFileSync(path))
  assert.equal(entry.seq, 1)
  assert.notEqual(entry.epoch, oldEpoch)
  await recovered.flush()
})

for (const missing of ['tail', 'cursor', 'older archives']) {
  test('rebuilds rotated statistics with missing ' + missing, async t => {
    const data = directory(t)
    const settings = { rotateBytes: 350 }
    const stats = createRegistryStats(data, settings)
    const path = join(data, journal)
    for (let seq = 1; seq <= 4; seq++) {
      stats.recordAttemptOutcome({ ...event, eventId: String(seq) })
      if (seq === 2) await stats.flush()
    }

    if (missing === 'older archives') rmSync(path + '.3')
    rmSync(path + (missing === 'tail' ? '.1' : '.2'))

    const recovered = createRegistryStats(data, settings)
    assert.equal(recovered.helperStats('codex').categories.review.success.count, missing === 'older archives' ? 2 : 3)
    assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: '4' }), false)
    assert.equal(recovered.recordAttemptOutcome({ ...event, eventId: '1' }), missing === 'older archives')
    await recovered.flush()
  })
}

test('shutdown append skips synchronous fsync on both a new and an existing journal', async t => {
  const data = directory(t)
  const fsync = t.mock.method(fs, 'fsyncSync', () => {})
  syncBuiltinESMExports()
  t.after(() => {
    fsync.mock.restore()
    syncBuiltinESMExports()
  })
  const stats = createRegistryStats(data, { rotateBytes: 350 })
  stats.recordAttemptOutcome(event, { sync: false })
  stats.recordAttemptOutcome({ ...event, eventId: 'shutdown' }, { sync: false })
  assert.equal(fsync.mock.callCount(), 0)
  assert.equal(readFileSync(join(data, journal), 'utf8').trimEnd().split('\n').length, 2)
  stats.recordAttemptOutcome({ ...event, eventId: 'normal' })
  assert.ok(fsync.mock.callCount() > 0)
  await stats.flush()
})

test('checkpoint yields between serializing helpers', async t => {
  const stats = createRegistryStats(directory(t))
  stats.recordAttemptOutcome(event)
  stats.recordAttemptOutcome({ ...event, agent: 'gpt', category: 'text', eventId: 'second' })

  const stringify = JSON.stringify
  let yielded = false
  let serialized = 0
  t.mock.method(JSON, 'stringify', value => {
    if (value?.categories) {
      if (++serialized === 1) queueMicrotask(() => { yielded = true })
      else assert.ok(yielded)
    }
    return stringify(value)
  })
  const flushed = stats.flush()
  assert.equal(serialized, 0)
  await flushed
  assert.equal(serialized, 2)
})
