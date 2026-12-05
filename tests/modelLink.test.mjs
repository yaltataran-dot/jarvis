import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyFailure, clearStop, createModelLink, isDefaultProfile, journalFile, modelStateFile, resolveProfile } from '../bridge/modelLink.mjs'

const box = () => mkdtempSync(join(tmpdir(), 'model-link-'))
const file = () => join(box(), 'deep', 'model-link.json')
const link = (o = {}) => createModelLink({ configDir: '/nowhere', stateFile: file(), runStatus: async () => ({ loggedIn: true, authMethod: 'claude.ai' }), ...o })
const signedIn = async (o) => {
  const m = link(o)
  await m.refresh()
  return m
}

test('no login: nothing goes out, and the page is told', async () => {
  const m = await signedIn({ runStatus: async () => ({ loggedIn: false }) })
  assert.equal(m.blockedReason().code, 'no-login')
  const s = m.status()
  assert.deepEqual([s.available, s.canAsk, s.state, s.auth.found, s.access], [false, false, 'no-login', false, 'unknown'])
})
test('a login found is not "connected": three separate answers', async () => {
  const m = await signedIn()
  const s = m.status()
  assert.deepEqual([s.available, s.canAsk, s.state, s.auth.found, s.access, s.lastAttempt], [null, true, 'login-found', true, 'unknown', null])
  assert.notEqual(s.available, false, 'the page does not call it down')
})
test('connected only after a reply was really seen', async () => {
  const m = await signedIn()
  m.reportOk()
  const s = m.status()
  assert.deepEqual([s.available, s.state, s.access, s.lastAttempt.ok], [true, 'connected', 'ok', true])
})
test('a passing failure after a good reply: the login stays found, the last attempt says failed, nothing stops', async () => {
  const m = await signedIn()
  m.reportOk()
  m.reportFailure({ status: 500 })
  const s = m.status()
  assert.deepEqual([s.available, s.canAsk, s.state, s.auth.found, s.lastAttempt.ok, s.lastAttempt.status], [null, true, 'last-failed', true, false, 500])
  assert.ok(s.lastOkAt)
})
test('before any answer about the login, it counts as none; a failed check keeps what was known', async () => {
  let r = { loggedIn: true }
  const m = link({ runStatus: async () => r })
  assert.equal(m.blockedReason().code, 'no-login')
  await m.refresh()
  r = { failed: 'timeout' }
  await m.refresh()
  assert.equal(m.blockedReason(), null)
})
test('a sign-in shows by itself; refreshSoon looks at most every half minute', async () => {
  let r = { loggedIn: false }, looks = 0, t = 1_000_000
  const m = link({ clock: () => t, runStatus: async () => (looks++, r) })
  await m.refresh()
  m.refreshSoon()
  assert.equal(looks, 1)
  t += 30_000
  r = { loggedIn: true }
  m.refreshSoon()
  await new Promise((d) => setImmediate(d))
  assert.equal(looks, 2)
  assert.equal(m.blockedReason(), null)
})

for (const [name, failure, code] of [
  ['403', { status: 403 }, 'restricted'],
  ['the verification text', { text: "Your account can't receive replies from Claude right now" }, 'restricted'],
  ['401', { status: 401 }, 'unauthorized'],
  ['authentication_failed', { error: 'authentication_failed' }, 'unauthorized'],
]) {
  test(`${name}: stops, survives a restart, and a login found again does not lift it`, async () => {
    const stateFile = file()
    const a = await signedIn({ stateFile })
    a.reportFailure(failure)
    assert.equal(a.blockedReason().code, code)
    await a.refresh()
    assert.equal(a.blockedReason().code, code)
    const b = await signedIn({ stateFile })
    assert.equal(b.blockedReason().code, code, 'after a restart')
    assert.deepEqual([b.status().available, b.status().canAsk, b.status().access], [false, false, 'refused'])
  })
}
test('a stop is not lifted by moving the service to another folder', async () => {
  const stateFile = file()
  const a = await signedIn({ stateFile, configDir: '/one' })
  a.reportFailure({ status: 403 })
  const b = await signedIn({ stateFile, configDir: '/other' })
  assert.equal(b.blockedReason().code, 'restricted')
})
test('what was seen of another folder is not claimed for this one', async () => {
  const stateFile = file()
  const a = await signedIn({ stateFile, configDir: '/one' })
  a.reportOk()
  const b = await signedIn({ stateFile, configDir: '/other' })
  assert.deepEqual([b.status().state, b.status().lastOkAt], ['login-found', null])
})
test('only the owner lifts it, with a reason, and a running service sees that without a restart', async () => {
  const stateFile = file()
  const m = await signedIn({ stateFile })
  m.reportFailure({ status: 403 })
  assert.throws(() => clearStop({ file: stateFile, reason: ' ' }))
  assert.equal(m.blockedReason().code, 'restricted')
  assert.equal(clearStop({ file: stateFile, reason: 'Anthropic verified' }).code, 'restricted')
  assert.equal(m.blockedReason(), null)
  m.reportFailure({ status: 403 })
  assert.equal(m.blockedReason().code, 'restricted', 'still refused: stopped again')
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).lastClear.reason, 'Anthropic verified')
})
test('nothing automatic lifts a stop: not a reply, not a login check, not time', async () => {
  let t = 1_000_000
  const stateFile = file()
  const m = await signedIn({ stateFile, clock: () => t })
  m.reportFailure({ status: 403 })
  m.reportOk()
  await m.refresh()
  t += 365 * 24 * 3600e3
  assert.equal(m.blockedReason().code, 'restricted')
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).stop.code, 'restricted')
})
test('the journal keeps failures, stops and clearings, privately, without the words of a refusal', async () => {
  const stateFile = file()
  const m = await signedIn({ stateFile })
  m.reportFailure({ status: 500 })
  m.reportFailure({ status: 403, text: 'Verification Portal org=SECRET-ORG' })
  clearStop({ file: stateFile, reason: 'verified' })
  const log = journalFile(stateFile)
  const text = readFileSync(log, 'utf8')
  assert.deepEqual(text.trim().split('\n').map((l) => JSON.parse(l).event), ['failed', 'failed', 'stopped', 'cleared'])
  assert.ok(!text.includes('SECRET-ORG'))
  assert.equal(statSync(log).mode & 0o777, 0o600)
})
test('perms: wide modes are named, and the login file is not read', () => {
  const dir = box()
  const stateFile = join(dir, 'state', 'model-link.json')
  const profile = join(dir, 'profile')
  mkdirSync(profile, { mode: 0o755 })
  writeFileSync(join(profile, '.credentials.json'), 'x', { mode: 0o644 })
  const script = new URL('../scripts/model-link.mjs', import.meta.url).pathname
  let out = ''
  try {
    execFileSync(process.execPath, [script, 'perms', profile], { env: { ...process.env, JARVIS_MODEL_STATE_FILE: stateFile }, encoding: 'utf8', stdio: 'pipe' })
  } catch (e) {
    out = e.stdout
  }
  assert.match(out, /login folder: 755 {2}← WIDER THAN 700/)
  assert.match(out, /login file: 644 {2}← WIDER THAN 600/)
  assert.match(out, /state file: absent/)
})
test('a first notice is sharpened by the result, and never softened', async () => {
  const m = await signedIn()
  m.reportFailure({ status: 403 })
  assert.match(m.blockedReason().message, /отказал/)
  m.reportFailure({ status: 403, text: 'Anthropic Verification Portal' })
  assert.match(m.blockedReason().message, /верификаци/)
  m.reportFailure({ status: 401 })
  assert.equal(m.blockedReason().code, 'restricted')
})
test('429: no stop; the hold survives a restart, ends at its time, and is cleared by a reply', async () => {
  let t = 1_000_000
  const stateFile = file()
  const a = await signedIn({ stateFile, clock: () => t })
  a.reportFailure({ status: 429, error: 'rate_limit', until: t + 60_000, clock: '16:20' })
  assert.equal(a.blockedReason(), null)
  assert.deepEqual([a.status().state, a.status().canAsk, a.status().available, a.status().access], ['limited', false, null, 'limited'])
  const b = await signedIn({ stateFile, clock: () => t })
  assert.deepEqual(b.savedLimit(), { until: t + 60_000, clock: '16:20' })
  b.reportFailure({ status: 429, until: t + 1000 })
  assert.equal(b.savedLimit().until, t + 60_000, 'a later hold is not shortened')
  t += 60_000
  assert.equal(b.savedLimit(), null)
  assert.equal(b.status().canAsk, true)
  b.reportFailure({ status: 429, until: t + 5000 })
  b.reportOk()
  assert.equal(b.savedLimit(), null)
})
test('an unreadable state file stops the questions rather than forgetting a refusal', async () => {
  const stateFile = file()
  const a = await signedIn({ stateFile })
  a.reportOk()
  writeFileSync(stateFile, '{not json')
  const b = await signedIn({ stateFile })
  assert.equal(b.blockedReason().code, 'state-unreadable')
  assert.equal(b.status().available, false)
  clearStop({ file: stateFile, reason: 'owner reset' })
  assert.equal(b.blockedReason()?.code ?? null, 'no-login', 'not asked while unreadable; the login is looked for now')
  await new Promise((d) => setImmediate(d))
  assert.equal(b.blockedReason(), null)
})
test('a state that cannot be saved is said, and the stop still holds in memory', async () => {
  const dir = box()
  writeFileSync(join(dir, 'blocker'), '')
  const m = await signedIn({ stateFile: join(dir, 'blocker', 'state.json') })
  m.reportFailure({ status: 403 })
  assert.equal(m.blockedReason().code, 'restricted')
  assert.equal(m.status().persisted, false)
})
test('the state file is private', async () => {
  const stateFile = file()
  const m = await signedIn({ stateFile })
  m.reportFailure({ status: 403 })
  assert.equal(statSync(stateFile).mode & 0o777, 0o600)
})
test('the default state file lives outside the release', () => {
  assert.equal(modelStateFile({}, '/home/x'), '/home/x/.jarvis/model-link.json')
  assert.equal(modelStateFile({ JARVIS_MODEL_STATE_FILE: '/s/f.json' }), '/s/f.json')
})

test('the default profile is refused by any path that leads to it, and an empty folder is used instead', async () => {
  const home = box()
  mkdirSync(join(home, '.claude'))
  const other = box()
  symlinkSync(join(home, '.claude'), join(other, 'link'))
  for (const raw of [join(home, '.claude'), `${home}/.claude/`, `${home}/x/../.claude`, join(other, 'link'), '/root/.claude']) {
    assert.equal(isDefaultProfile(raw, home), true, raw)
    const p = resolveProfile({ CLAUDE_CONFIG_DIR: raw }, { home })
    assert.equal(p.refused, true, raw)
    assert.ok(!isDefaultProfile(p.dir, home), raw)
  }
  let asked = false
  const m = link({ profileRefused: true, runStatus: async () => ((asked = true), { loggedIn: true }) })
  await m.refresh()
  assert.equal(asked, false, 'not even looked at')
  assert.deepEqual([m.status().state, m.status().available], ['default-profile-refused', false])
})
test('unset: an empty folder; a named one: that one', () => {
  const home = box()
  const empty = resolveProfile({}, { home })
  assert.equal(empty.source, 'empty')
  assert.ok(!isDefaultProfile(empty.dir, home))
  assert.deepEqual(resolveProfile({ CLAUDE_CONFIG_DIR: '/srv/login' }, { home }), { dir: '/srv/login', source: 'service', refused: false })
})

test('429 and other failures do not stop the login', () => {
  assert.deepEqual(classifyFailure({ status: 429 }), { stop: null, reason: 'usage-limit' })
  assert.deepEqual(classifyFailure({ status: 500 }), { stop: null, reason: 'failed-500' })
  assert.deepEqual(classifyFailure({}), { stop: null, reason: 'failed' })
})
test('the refusal text is judged, not kept; the status names no path, account or credentials', async () => {
  const stateFile = file()
  const m = await signedIn({ stateFile, configDir: '/secret/profile' })
  m.reportFailure({ status: 403, text: 'Verification Portal https://portal.anthropic.com/verify?org=SECRET-ORG' })
  assert.ok(!readFileSync(stateFile, 'utf8').includes('SECRET-ORG'))
  const out = JSON.stringify(m.status())
  assert.ok(!out.includes('SECRET-ORG') && !out.includes('/secret/profile'))
})

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
test('no registry, no profile names and no switching left in the bridge', () => {
  for (const f of ['../bridge/server.mjs', '../bridge/turns.mjs', '../bridge/failures.mjs']) {
    const s = read(f)
    for (const gone of ['GATEWAY', 'claudeGateway', 'JARVIS_GATEWAY_DIR', 'restartSession', 'atBoundary', 'claude-gateway', 'createAccounts', 'JARVIS_CLAUDE_BACKUP_DIR', 'SWITCH_ON_LIMIT', 'allLoginsLimited', 'heacox', 'sveridov', 'donskoy']) assert.ok(!s.includes(gone), `${f}: ${gone}`)
  }
  assert.ok(!existsSync(new URL('../bridge/claudeGateway.mjs', import.meta.url)))
  assert.ok(!existsSync(new URL('../bridge/accounts.mjs', import.meta.url)))
})
test('wiring: every refusal stops at once and is saved, no retry is set to zero, and the agent gets only the one folder', () => {
  const s = read('../bridge/server.mjs').replace(/\r/g, '')
  assert.match(s, /\[401, 403, 429\]\.includes\(msg\.error_status\)/)
  assert.ok(s.indexOf('MODEL_LINK.reportFailure({ status: msg.error_status') < s.indexOf('void Promise.resolve(s.interrupt?.())'), 'saved before the turn is cut')
  assert.match(s, /AGENT_ENV\.CLAUDE_CONFIG_DIR = PROFILE\.dir/)
  assert.doesNotMatch(s, /join\(homedir\(\), '\.claude'\)/)
  assert.match(s, /const stopped = MODEL_LINK\.blockedReason\(\)/)
  assert.match(s, /if \(saved\) LIMIT\.hold\(saved\.until, saved\.clock\)/)
  assert.match(s, /process\.env\.JARVIS_CLAUDE_ALLOW_ENV_LOGIN === '1'/)
})
test('nothing here opens a credentials file; the owner\'s command looks at its mode only', () => {
  assert.doesNotMatch(read('../bridge/modelLink.mjs'), /\.credentials|\.claude\.json/)
  const script = read('../scripts/model-link.mjs')
  assert.doesNotMatch(script, /readFileSync\([^)]*(folder|credentials)/)
  assert.doesNotMatch(script, /\.claude\.json/)
})
test('wiring: no session opens while the questions are stopped or held, and traffic beside the questions is off', () => {
  const s = read('../bridge/server.mjs').replace(/\r/g, '')
  const start = s.slice(s.indexOf('const startSession = (resume = null) => {'), s.indexOf('const s = openSession(resume)'))
  assert.match(start, /if \(!MODEL_LINK\.mayOpenSession\(\)\)/)
  assert.match(s, /if \(!session\) startSession\(sessionId\)/)
  assert.match(s, /AGENT_ENV\.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC \?\?= '1'/)
  assert.match(s, /verdict = \{ ok: false, reason: 'model-stopped' \}/)
  assert.doesNotMatch(s, /setInterval\(\(\) => void MODEL_LINK\.refresh\(\)/, 'no timed request on a login')
})
test('while stopped, Claude Code is not even asked about the login', async () => {
  let looks = 0
  const stateFile = file()
  const count = async () => (looks++, { loggedIn: true })
  const a = await signedIn({ stateFile, runStatus: count })
  assert.equal(looks, 1)
  a.reportFailure({ status: 403 })
  await a.refresh()
  a.refreshSoon()
  await a.lookForLogin()
  assert.equal(looks, 1)
  const b = await signedIn({ stateFile, runStatus: count })
  assert.equal(looks, 1, 'nor after a restart')
  assert.deepEqual([b.status().auth.found, b.mayOpenSession()], [null, false])
  clearStop({ file: stateFile, reason: 'verified' })
  b.blockedReason()
  await new Promise((d) => setImmediate(d))
  assert.equal(looks, 2, 'asked once it is lifted')
  assert.equal(b.mayOpenSession(), true)
})
test('with a login, the timer does not ask again; without one, it looks', async () => {
  let looks = 0, r = { loggedIn: false }
  const m = link({ runStatus: async () => (looks++, r) })
  await m.lookForLogin()
  r = { loggedIn: true }
  await m.lookForLogin()
  await m.lookForLogin()
  assert.equal(looks, 2)
})
test('a limit holds the session too, and only until its time', async () => {
  let t = 1_000_000
  const m = await signedIn({ clock: () => t })
  assert.equal(m.mayOpenSession(), true)
  m.reportFailure({ status: 429, until: t + 1000 })
  assert.equal(m.mayOpenSession(), false)
  t += 1000
  assert.equal(m.mayOpenSession(), true)
})
test('the owner\'s clearing command needs a reason', () => {
  const env = { ...process.env, JARVIS_MODEL_STATE_FILE: file() }
  const script = new URL('../scripts/model-link.mjs', import.meta.url).pathname
  assert.throws(() => execFileSync(process.execPath, [script, 'clear'], { env, stdio: 'pipe' }))
  assert.match(execFileSync(process.execPath, [script, 'clear', '--reason', 'x'], { env, encoding: 'utf8' }), /no stop/)
})
