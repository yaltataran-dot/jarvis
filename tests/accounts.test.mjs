import { test as baseTest } from 'node:test'
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
// accounts.mjs (a second Claude login with rotation) is not part of this build: the live bridge runs one profile
// (tests recommendation 06.12.2026). The tests stay, skipped with that reason, until the feature returns or they are retired by the owner.
const haveAccounts = existsSync(new URL('../bridge/accounts.mjs', import.meta.url))
const test = haveAccounts ? baseTest : (name, ...rest) => baseTest(name, { skip: 'bridge/accounts.mjs is not in this build' }, () => {})
const { createAccounts } = haveAccounts ? await import('../bridge/accounts.mjs') : {}

const T = Date.UTC(2026, 9, 17, 15, 20)
const MIN = 60_000

// The tests below up to "rotating off" run with rotateOnLimit: a limited login passed over for the
// next one (JARVIS_CLAUDE_SWITCH_ON_LIMIT=1). The default, not rotating, is tested after them.

test('with no backup directory there is one login, and nothing to switch to', () => {
  const a = createAccounts()
  assert.deepEqual(a.labels(), ['primary'])
  assert.equal(a.switchable(), false)
  assert.equal(a.pick(T), 'primary')
  a.hold('primary', T + 10 * MIN, '15:30')
  assert.equal(a.pick(T), null)
  assert.deepEqual(a.blocked(T), { until: T + 10 * MIN, clock: '15:30', limited: true })
  // Past its time: back, exactly as the single pause behaved before.
  assert.equal(a.pick(T + 10 * MIN), 'primary')
  assert.equal(a.blocked(T + 10 * MIN), null)
})

test('the primary is preferred, the backup taken only while the primary is held off', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: './local' })
  assert.deepEqual(a.labels(), ['primary', 'backup'])
  assert.equal(a.switchable(), true)
  assert.equal(a.pick(T), 'primary')
  a.hold('primary', T + 60 * MIN, '16:20')
  assert.equal(a.pick(T), 'backup')
  assert.equal(a.blocked(T), null)
  // The primary's time passes: it is the first choice again.
  assert.equal(a.pick(T + 60 * MIN), 'primary')
})

test('each login has its own limit and its own time', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: '/b' })
  a.hold('primary', T + 60 * MIN, '16:20')
  a.hold('backup', T + 30 * MIN, '15:50')
  assert.equal(a.held('primary', T), true)
  assert.equal(a.held('backup', T), true)
  // Both held: the wait is the sooner of the two, with that one's clock.
  assert.deepEqual(a.blocked(T), { until: T + 30 * MIN, clock: '15:50', limited: true })
  assert.equal(a.pick(T + 30 * MIN), 'backup')
  assert.equal(a.held('primary', T + 30 * MIN), true)
})

test('the soonest login back gave no time: no clock is shown, rather than a later one', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: '/b' })
  a.hold('primary', T + 120 * MIN, '17:20')
  a.hold('backup', T + 15 * MIN, null, 'down')
  // One limited, one set aside: not every login is at its limit, so it is not called one.
  assert.deepEqual(a.blocked(T), { until: T + 15 * MIN, clock: null, limited: false })
})

test('a shorter hold never cuts a longer one short', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: '/b' })
  a.hold('primary', T + 60 * MIN, '16:20')
  a.hold('primary', T + 1 * MIN, null)
  assert.equal(a.held('primary', T + 30 * MIN), true)
  a.hold('primary', T + 90 * MIN, '16:50')
  assert.equal(a.held('primary', T + 80 * MIN), true)
})

test('only the backup gets a config directory; the primary environment is passed as it is', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: './local' })
  const base = { PATH: '/usr/bin', HOME: '/root', ENABLE_TOOL_SEARCH: 'false' }
  assert.equal(a.env('primary', base), base)
  assert.deepEqual(a.env('backup', base), { ...base, CLAUDE_CONFIG_DIR: './local' })
  // The primary's own CLAUDE_CONFIG_DIR, when the bridge was given one, is left alone.
  const own = { ...base, CLAUDE_CONFIG_DIR: '/srv/claude' }
  assert.equal(a.env('primary', own).CLAUDE_CONFIG_DIR, '/srv/claude')
  assert.equal(createAccounts().env('backup', base), base)
})

test('labels are all the state ever holds: no email, no path in what it reports', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDir: './local' })
  a.hold('primary', T + MIN, '15:21')
  a.hold('backup', T + MIN, '15:21')
  const seen = JSON.stringify([a.labels(), a.pick(T), a.blocked(T)])
  assert.doesNotMatch(seen, /@|second-login|\/ro{2}t/)
  const three = createAccounts({ rotateOnLimit: true, backupDirs: ['./local', 'C:\\Users\\someone\\.claude-third'] })
  for (const l of three.labels()) three.hold(l, T + MIN, '15:21')
  assert.doesNotMatch(JSON.stringify([three.labels(), three.pick(T), three.blocked(T)]), /@|second-login|third|root|Users/)
})

test('three logins: labelled in the order given, each with its own directory', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDirs: ['./local', './local'] })
  assert.deepEqual(a.labels(), ['primary', 'backup', 'backup2'])
  assert.equal(a.switchable(), true)
  const base = { PATH: '/usr/bin' }
  assert.equal(a.env('primary', base), base)
  assert.equal(a.env('backup', base).CLAUDE_CONFIG_DIR, './local')
  assert.equal(a.env('backup2', base).CLAUDE_CONFIG_DIR, './local')
})

test('one directory in the list is the same as backupDir: the label stays "backup"', () => {
  assert.deepEqual(createAccounts({ rotateOnLimit: true, backupDirs: ['/b'] }).labels(), ['primary', 'backup'])
  assert.deepEqual(createAccounts({ rotateOnLimit: true, backupDirs: [] }).labels(), ['primary'])
  // Empty entries are skipped, not given a label.
  assert.deepEqual(createAccounts({ rotateOnLimit: true, backupDirs: ['', '/b', null] }).labels(), ['primary', 'backup'])
  // The list wins when both are given.
  assert.deepEqual(createAccounts({ rotateOnLimit: true, backupDirs: ['/b', '/c'], backupDir: '/old' }).env('backup', {}), { CLAUDE_CONFIG_DIR: '/b' })
})

test('three logins: each taken in order while the ones before it are held, and the primary first again when it is back', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDirs: ['/b', '/c'] })
  assert.equal(a.pick(T), 'primary')
  a.hold('primary', T + 60 * MIN, '16:20')
  assert.equal(a.pick(T), 'backup')
  a.hold('backup', T + 30 * MIN, '15:50')
  assert.equal(a.pick(T), 'backup2')
  assert.equal(a.blocked(T), null)
  a.hold('backup2', T + 90 * MIN, '16:50')
  assert.equal(a.pick(T), null)
  assert.deepEqual(a.blocked(T), { until: T + 30 * MIN, clock: '15:50', limited: true })
  assert.equal(a.pick(T + 30 * MIN), 'backup')
  assert.equal(a.pick(T + 60 * MIN), 'primary')
})

test('pick leaves out the logins already tried, even when one of them is free again', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDirs: ['/b', '/c'] })
  assert.equal(a.pick(T, ['primary']), 'backup')
  assert.equal(a.pick(T, ['primary', 'backup']), 'backup2')
  assert.equal(a.pick(T, ['primary', 'backup', 'backup2']), null)
  a.hold('backup2', T + MIN, null)
  assert.equal(a.pick(T, ['primary', 'backup']), null)
})

test('every login set aside rather than limited: blocked, but not a limit', () => {
  const a = createAccounts({ rotateOnLimit: true, backupDirs: ['/b', '/c'] })
  for (const l of a.labels()) a.hold(l, T + 15 * MIN, null, 'down')
  assert.deepEqual(a.blocked(T), { until: T + 15 * MIN, clock: null, limited: false })
  // The limit on one of them does not make the rest a limit either.
  a.hold('primary', T + 60 * MIN, '16:20', 'rate')
  assert.equal(a.blocked(T).limited, false)
})

// -- rotating off: the default -------------------------------------------------------------

test('rotating off (the default): a limited login is not passed over for a backup — its limit stands, as one login\'s', () => {
  const a = createAccounts({ backupDirs: ['/b', '/c'] })
  assert.equal(a.switchable(), true)
  a.hold('primary', T + 60 * MIN, '16:20')
  assert.equal(a.pick(T), null)
  assert.equal(a.pick(T, ['primary']), null, 'nor for a question already on it')
  assert.deepEqual(a.blocked(T), { until: T + 60 * MIN, clock: '16:20', limited: true, one: true })
  assert.equal(a.pick(T + 60 * MIN), 'primary', 'back after its time')
  assert.equal(a.blocked(T + 60 * MIN), null)
})

test('rotating off: a login set aside (refused, or would not start) is passed over for the next, and taken back after its time', () => {
  const a = createAccounts({ backupDirs: ['/b', '/c'] })
  a.hold('primary', T + 15 * MIN, null, 'down')
  assert.equal(a.pick(T), 'backup')
  assert.equal(a.pick(T, ['primary', 'backup']), 'backup2', 'the next one not tried')
  assert.equal(a.blocked(T), null)
  // The backup it went to then at its limit: that limit stands, backup2 is not used for it.
  a.hold('backup', T + 30 * MIN, '15:50')
  assert.equal(a.pick(T), null)
  assert.deepEqual(a.blocked(T), { until: T + 30 * MIN, clock: '15:50', limited: true, one: true })
  assert.equal(a.pick(T + 15 * MIN), 'primary')
})

test('rotating off: every login set aside is blocked, but not a limit — as before', () => {
  const a = createAccounts({ backupDirs: ['/b'] })
  a.hold('primary', T + 15 * MIN, null, 'down')
  a.hold('backup', T + 10 * MIN, null, 'down')
  assert.equal(a.pick(T), null)
  assert.deepEqual(a.blocked(T), { until: T + 10 * MIN, clock: null, limited: false })
})

test('reason: why a login is held off, for the log — the limit or set aside — and null once it is back', () => {
  const a = createAccounts({ backupDirs: ['/b'] })
  assert.equal(a.reason('primary', T), null)
  a.hold('primary', T + 10 * MIN, '15:30')
  a.hold('backup', T + 15 * MIN, null, 'down')
  assert.equal(a.reason('primary', T), 'rate')
  assert.equal(a.reason('backup', T), 'down')
  assert.equal(a.reason('primary', T + 10 * MIN), null)
})

test('one login: the same with rotating on or off', () => {
  for (const rotateOnLimit of [false, true]) {
    const a = createAccounts({ rotateOnLimit })
    a.hold('primary', T + 10 * MIN, '15:30')
    assert.equal(a.pick(T), null)
    assert.deepEqual(a.blocked(T), { until: T + 10 * MIN, clock: '15:30', limited: true })
  }
})
