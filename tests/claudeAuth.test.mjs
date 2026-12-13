import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { childEnv, inspect, login, logout, profiles, status } from '../scripts/claude-auth.mjs'

// A stand-in for the Claude Code binary: the login of a profile is a file in its folder; no network, no real account.
function stand({ developerAccount = 'org-1', engineAccount = 'org-1', loginFails = false, stop = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claude-auth-'))
  const engine = join(home, 'engine'); const developer = join(home, '.claude')
  mkdirSync(engine); mkdirSync(developer); mkdirSync(join(home, '.jarvis'))
  const calls = join(home, 'calls.jsonl')
  const bin = join(home, 'claude')
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path')
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude')
const file = path.join(dir, 'signed-in')
const [, cmd] = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cmd, dir, env: Object.keys(process.env) }) + '\\n')
if (cmd === 'login') { if (${loginFails}) process.exit(1); fs.writeFileSync(file, dir === ${JSON.stringify(engine)} ? ${JSON.stringify(engineAccount)} : ${JSON.stringify(developerAccount)}) }
if (cmd === 'logout') fs.rmSync(file, { force: true })
if (cmd === 'status') {
  const on = fs.existsSync(file)
  console.log(JSON.stringify(on ? { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro', orgId: fs.readFileSync(file, 'utf8'), email: 'owner@example.invalid' } : { loggedIn: false }))
}
`)
  chmodSync(bin, 0o755)
  const state = join(home, '.jarvis', 'model-link.json')
  if (stop) writeFileSync(state, JSON.stringify({ version: 1, profile: engine, stop: { code: stop, reason: 'x', at: 't' }, limit: null, lastAttempt: null, lastOkAt: null }))
  const env = { PATH: process.env.PATH, HOME: home, JARVIS_CLAUDE_DEV_BIN: bin, JARVIS_CLAUDE_ENGINE_BIN: bin, JARVIS_CLAUDE_ENGINE_DIR: engine,
    CLAUDE_CODE_OAUTH_TOKEN: 'must-not-pass', ANTHROPIC_API_KEY: 'must-not-pass' }
  const read = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  return { home, engine, developer, env, state, calls: read, options: { env, home, say: () => {} }, end: () => rmSync(home, { recursive: true, force: true }) }
}
const saved = (s) => JSON.parse(readFileSync(join(s.home, '.jarvis', 'claude-auth-status.json'), 'utf8'))

test('no token of the caller reaches Claude Code and the developer keeps the default profile', () => {
  const s = stand()
  const [developer, engine] = profiles(s.env, s.home)
  assert.equal(childEnv(developer, s.env).CLAUDE_CONFIG_DIR, undefined)
  assert.equal(childEnv(engine, s.env).CLAUDE_CONFIG_DIR, s.engine)
  for (const p of [developer, engine]) for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) assert.equal(childEnv(p, s.env)[k], undefined)
  s.end()
})

test('one procedure signs both profiles in, each in its own folder, and lifts a login stop', async () => {
  const s = stand({ stop: 'unauthorized' })
  const r = await login('all', s.options)
  assert.deepEqual(r.done, { developer: true, engine: true })
  assert.equal(r.unblocked, true)
  assert.deepEqual(s.calls().filter((c) => c.cmd === 'login').map((c) => c.dir), [s.developer, s.engine])
  assert.equal(JSON.parse(readFileSync(s.state, 'utf8')).stop, null)
  assert.equal(saved(s).sameAccount, true)
  s.end()
})

test('different accounts, a failed sign-in or an Anthropic check leave the stop in place', async () => {
  for (const options of [{ engineAccount: 'org-2', stop: 'unauthorized' }, { loginFails: true, stop: 'unauthorized' }, { stop: 'verification' }]) {
    const s = stand(options)
    const r = await login('all', s.options)
    assert.equal(r.unblocked, false, JSON.stringify(options))
    assert.equal(JSON.parse(readFileSync(s.state, 'utf8')).stop.code, options.stop)
    s.end()
  }
})

test('a stopped engine is not asked, and the saved summary holds no address, account or token', async () => {
  const s = stand({ stop: 'unauthorized' })
  writeFileSync(join(s.developer, 'signed-in'), 'org-1')
  await status(s.options)
  assert.deepEqual(s.calls().map((c) => c.dir), [s.developer])
  const text = readFileSync(join(s.home, '.jarvis', 'claude-auth-status.json'), 'utf8')
  assert.doesNotMatch(text, /owner@|org-1|must-not-pass|account"/)
  assert.equal(saved(s).profiles[1].state, 'stopped')
  s.end()
})

test('logout revokes one profile only; the default folder is refused for the engine', async () => {
  const s = stand()
  await login('all', s.options)
  await logout('engine', s.options)
  assert.equal(saved(s).profiles[0].state, 'signed-in')
  assert.equal(saved(s).profiles[1].state, 'signed-out')
  const refused = profiles({ ...s.env, JARVIS_CLAUDE_ENGINE_DIR: s.developer }, s.home)[1]
  assert.equal((await inspect(refused, s.options)).state, 'profile-not-set')
  await assert.rejects(login('everything', s.options), /target/)
  s.end()
})
