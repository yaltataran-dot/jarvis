import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeTurnLog, repeatedRun, sanitize, type Stamped } from '../src/lib/turnLog.ts'
import { createTurnLog } from '../bridge/turnLog.mjs'

/** A log with a clock and timers the test moves by hand. */
function rig(opts: { dialog?: boolean } = {}) {
  let t = 1_000
  const out: Stamped[] = []
  const timers: { at: number; fn: () => void; dead: boolean }[] = []
  const log = makeTurnLog({
    ...opts,
    out: (e) => out.push(e),
    now: () => t,
    setTimer: (fn, ms) => {
      const h = { at: t + ms, fn, dead: false }
      timers.push(h)
      return h
    },
    clearTimer: (h) => {
      ;(h as { dead: boolean }).dead = true
    },
  })
  const tick = (ms: number) => {
    t += ms
    for (const h of timers) if (!h.dead && h.at <= t) ((h.dead = true), h.fn())
  }
  return { log, out, tick, steps: () => out.map((e) => e.step) }
}

test('events share one tid, carry dt, and a new phrase gets a new tid', () => {
  const r = rig()
  r.log.event('rec:start', { mode: 'command' })
  r.tick(900)
  r.log.event('voice:emit', { len: 12 })
  r.tick(40)
  r.log.event('app:respond', { len: 12 })
  r.log.event('rec:start')
  assert.deepEqual(r.out.map((e) => [e.tid, e.dt]), [['t1', 0], ['t1', 900], ['t1', 40], ['t2', 0]])
  assert.equal(typeof r.out[1].t, 'number')
})

test('dialogue words are dropped unless dialog logging is on; secrets never survive', () => {
  const off = rig()
  off.log.event('voice:emit', { len: 5, text: 'секретная фраза', why: 'heard "привет" — not his name' })
  assert.deepEqual(off.out[0].info, { len: 5, why: 'heard "…" — not his name' })
  const on = rig({ dialog: true })
  on.log.event('voice:emit', { text: 'привет' })
  assert.equal(on.out[0].info.text, 'привет')
  const s = sanitize(
    { a: 'key sk-ant-abcdef123456', b: 'Authorization: Bearer abc.def-ghijkl', c: 'token=hunter2', d: 'x'.repeat(40) },
    true,
  )
  assert.deepEqual(Object.values(s), ['key ***', 'Authorization: ***', '***', '***'])
})

test('an ask with no first word in 20 s is reported hung; a first word cancels it', () => {
  const r = rig()
  r.log.event('rec:start')
  r.log.event('ask:sent', { id: 'a' })
  r.tick(19_999)
  assert.ok(!r.steps().includes('warn:hung'))
  r.tick(1)
  assert.equal(r.steps().at(-1), 'warn:hung')
  assert.equal(r.out.at(-1)!.info.waitedMs, 20_000)

  const ok = rig()
  ok.log.event('ask:sent')
  ok.tick(3_000)
  ok.log.event('ask:first-delta')
  ok.tick(60_000)
  assert.ok(!ok.steps().includes('warn:hung'))
})

test('duplicate phrases, repeated runs and unanswered stops are flagged', () => {
  assert.equal(repeatedRun('отмени 23:15 23 15'), true)
  assert.equal(repeatedRun('отмени встречу в 23:15'), false)

  const r = rig()
  r.log.event('voice:emit', { text: 'отмени 23:15 23 15' })
  assert.ok(r.steps().includes('warn:repeat-in-phrase'))
  r.log.event('voice:emit', { text: 'какая погода' })
  r.tick(2000)
  r.log.event('voice:emit', { text: 'Какая погода?' })
  assert.ok(r.steps().includes('warn:duplicate'))

  const stop = rig()
  stop.log.event('floor:speak:start')
  stop.log.event('voice:emit', { text: 'стоп' })
  stop.tick(2_000)
  assert.equal(stop.steps().at(-1), 'warn:stop-missed')
  const heeded = rig()
  heeded.log.event('floor:speak:start')
  heeded.log.event('voice:emit', { text: 'стоп' })
  heeded.log.event('floor:speak:cut')
  heeded.tick(5_000)
  assert.ok(!heeded.steps().includes('warn:stop-missed'))
  const idle = rig()
  idle.log.event('voice:emit', { text: 'стоп' })
  idle.tick(5_000)
  assert.ok(!idle.steps().includes('warn:stop-missed'), 'a stop with nothing to stop is not a miss')
})

test('the file log rotates at the size limit and keeps at most three files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    const log = createTurnLog({ dir, maxBytes: 600, files: 3 })
    for (let i = 0; i < 60; i++) log.add('voice:emit', { tid: 't1', dt: i, len: 5, text: 'dialogue words' })
    await log.idle()
    const names = (await readdir(dir)).sort()
    assert.deepEqual(names, ['trace.jsonl', 'trace.jsonl.1', 'trace.jsonl.2'])
    for (const n of names) assert.ok((await stat(join(dir, n))).size <= 600, `${n} within the limit`)
    const line = JSON.parse((await readFile(join(dir, 'trace.jsonl'), 'utf8')).trim().split('\n').at(-1)!)
    assert.equal(line.step, 'voice:emit')
    assert.equal(line.tid, 't1')
    assert.ok(!('text' in line), 'dialogue words are not written by default')
    assert.equal(typeof line.t, 'number')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an unwritable log directory costs lines, never throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    await writeFile(join(dir, 'file'), '')
    const log = createTurnLog({ dir: join(dir, 'file', 'logs') }) // a directory under a plain file
    assert.doesNotThrow(() => log.add('x', {}))
    await log.idle()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('failed rotation truncates the active trace or drops lines until rotation recovers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    let canTruncate = true
    let truncations = 0
    const denied = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) }
    const log = createTurnLog({ dir, maxBytes: 120, fsImpl: {
      ...fs, rename: denied, truncate: async (path, size) => {
        if (!canTruncate) return denied()
        truncations++
        await fs.truncate(path, size)
      },
    }, logError: () => {} })
    for (let i = 0; i < 10; i++) log.add('x', { data: 'one event' }, i)
    await log.idle()
    assert.ok(truncations > 0)
    assert.ok((await stat(log.path)).size <= 120)
    canTruncate = false
    for (let i = 0; i < 10; i++) log.add('x', { data: 'one event' }, i)
    await log.idle()
    const { lost } = log.health()
    assert.ok(lost > 0)
    assert.ok((await stat(log.path)).size <= 120)
    canTruncate = true
    log.add('recovered', {})
    await log.idle()
    assert.equal(JSON.parse((await readFile(log.path, 'utf8')).trim()).lost, lost)
    assert.equal(log.health().ok, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('failed appends report each error code at most once per ten minutes and carry losses forward', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    let now = 0
    let code = 'ENOSPC'
    const errors: string[] = []
    const log = createTurnLog({ dir, now: () => now, logError: (message) => errors.push(message),
      fsImpl: { ...fs, appendFile: async (path, data) => {
        if (code) throw Object.assign(new Error('write failed'), { code })
        await fs.appendFile(path, data)
      } },
    })
    for (const [at, errorCode] of [[0, 'ENOSPC'], [1, 'EIO'], [599_999, 'ENOSPC'], [600_000, 'ENOSPC']] as const) {
      now = at
      code = errorCode
      assert.doesNotThrow(() => log.add('lost', {}))
      await log.idle()
    }
    assert.deepEqual(errors.map((message) => message.split(' ').at(-1)), ['ENOSPC', 'EIO', 'ENOSPC'])
    assert.deepEqual(log.health(), { ok: false, lastError: 'ENOSPC', lastErrorAt: 600_000, lost: 4 })
    code = ''
    log.add('recovered', {})
    log.add('next', {})
    await log.idle()
    const lines = (await readFile(log.path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(lines.map(({ step, lost }) => [step, lost]), [['recovered', 4], ['next', undefined]])
    assert.deepEqual(log.health(), { ok: true, lastError: 'ENOSPC', lastErrorAt: 600_000, lost: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed rename with successful truncation is visible until the next successful append', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    let now = 0
    const errors: string[] = []
    const duringAppend: ReturnType<ReturnType<typeof createTurnLog>['health']>[] = []
    const log = createTurnLog({ dir, maxBytes: 40, now: () => now,
      logError: (message) => errors.push(message),
      fsImpl: {
        rename: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
        appendFile: async (path, data) => {
          duringAppend.push(log.health())
          await fs.appendFile(path, data)
        },
      },
    })
    log.add('initial', {}, 0)
    await log.idle()
    for (const at of [0, 599_999, 600_000]) {
      now = at
      log.add('rotated', {}, at)
      await log.idle()
      assert.deepEqual(duringAppend.at(-1), { ok: false, lastError: 'EACCES', lastErrorAt: at, lost: 0 })
      assert.deepEqual(log.health(), { ok: true, lastError: 'EACCES', lastErrorAt: at, lost: 0 })
      assert.deepEqual(JSON.parse(await readFile(log.path, 'utf8')), { t: at, step: 'rotated' })
    }
    assert.equal(errors.length, 2)
    for (const message of errors) assert.match(message, /rotation failed: EACCES/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a partial append is separated from recovered JSON lines, including the loss count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jarvis-log-'))
  try {
    let fail = false
    const log = createTurnLog({ dir, logError: () => {}, fsImpl: {
      appendFile: async (path, data) => {
        if (fail) {
          await fs.appendFile(path, data.slice(0, Math.floor(data.length / 2)))
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        }
        await fs.appendFile(path, data)
      },
    } })
    log.add('before', {}, 0)
    await log.idle()
    fail = true
    log.add('partial', {}, 1)
    await log.idle()
    fail = false
    log.add('recovered', {}, 2)
    log.add('next', {}, 3)
    await log.idle()
    const lines = (await readFile(log.path, 'utf8')).split('\n').filter(Boolean)
    assert.throws(() => JSON.parse(lines[1]), SyntaxError)
    assert.deepEqual(lines.filter((_, i) => i !== 1).map((line) => JSON.parse(line)), [
      { t: 0, step: 'before' },
      { t: 2, step: 'recovered', lost: 1 },
      { t: 3, step: 'next' },
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
