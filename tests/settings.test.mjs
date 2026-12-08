import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync as readDir, symlinkSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { loadSource, sourceBetween, serverSource } from './serverSource.mjs'

const settings = (env, result, source, bindings = {}) => loadSource(source, result, { process: { env }, ...bindings })
const languageFrom = (env) => settings(env, 'LANG', sourceBetween('const LANG =', '// The one Claude login'))
const configuredServers = (homedir) => loadSource(sourceBetween('function configuredServers()', 'const LIVE_REGISTRY'), 'configuredServers()', { homedir, readFileSync, join })
const pcRoots = (env, PROJECT_ROOT) => settings(env, 'PC_ROOTS', sourceBetween('const PC_ROOTS =', '// Use the same owner'), { PROJECT_ROOT })
const fileRoots = (env, bindings) => settings(env, 'FILE_ROOTS', sourceBetween('const FILE_ROOTS =', '/** True when'), {
  ...bindings, TEST_AGENT: false, resolvePath: resolve, realpathSync,
})

const deepgram = readFileSync(new URL('../bridge/deepgramProxy.mjs', import.meta.url), 'utf8')
const cleanKey = loadSource(deepgram.slice(deepgram.indexOf('export function keyProblem'), deepgram.indexOf('export function slim')).replaceAll('export function', 'function'), 'cleanKey')
const createVoiceKeys = ({ env }) => settings(env, '{ elevenKey, deepgramKey, sttEngine }',
  sourceBetween('const elevenKey =', '/** Agent sessions a page'), { cleanKey })

const withHome = (t, claudeJson) => {
  const home = mkdtempSync(join(tmpdir(), 'jarvis-settings-unit-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  if (claudeJson !== undefined) writeFileSync(join(home, '.claude.json'), typeof claudeJson === 'string' ? claudeJson : JSON.stringify(claudeJson(home)))
  return home
}

test('language: ru by default and for "ru"; "en" in any case and spacing; VITE_LANG when JARVIS_LANG is unset', (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  assert.equal(languageFrom({}), 'ru')
  assert.equal(languageFrom({ JARVIS_LANG: ' RU ' }), 'ru')
  assert.equal(languageFrom({ JARVIS_LANG: ' En ' }), 'en')
  assert.equal(languageFrom({ VITE_LANG: 'en' }), 'en')
  assert.equal(languageFrom({ JARVIS_LANG: 'ru', VITE_LANG: 'en' }), 'ru', 'JARVIS_LANG first')
  assert.equal(languageFrom({ JARVIS_LANG: '', VITE_LANG: 'en' }), 'ru', 'an empty JARVIS_LANG is still set')
  assert.equal(warn.mock.callCount(), 0)
  assert.equal(languageFrom({ JARVIS_LANG: 'De' }), 'ru')
  assert.deepEqual(warn.mock.calls[0].arguments, ['[jarvis] JARVIS_LANG="de" is not ru or en — using ru.'])
})

test('MCP servers: the global block, then the home project\'s; missing config is empty and malformed config preserves the registry', (t) => {
  const home = withHome(t, (h) => ({
    mcpServers: { a: { command: 'x' }, shared: { command: 'global' } },
    projects: { [h]: { mcpServers: { b: { command: 'y' }, shared: { command: 'project' } } }, '/elsewhere': { mcpServers: { c: {} } } },
  }))
  const servers = configuredServers(() => home)
  assert.deepEqual(Object.keys(servers), ['a', 'shared', 'b'])
  assert.equal(servers.shared.command, 'project', 'the project scope wins')
  assert.deepEqual(configuredServers(() => withHome(t)), {})
  assert.deepEqual(configuredServers(() => withHome(t, '{ not json')), null)
  assert.deepEqual(configuredServers(() => withHome(t, () => ({}))), {})
})

test('ElevenLabs key comes only from the environment, never the MCP config', (t) => {
  const home = withHome(t, () => ({ mcpServers: { elevenlabs: { env: { ELEVENLABS_API_KEY: 'from-config' } } } }))
  assert.equal(createVoiceKeys({ env: { ELEVENLABS_API_KEY: 'from-env' }, homedir: () => home }).elevenKey(), 'from-env')
  assert.equal(createVoiceKeys({ env: {}, homedir: () => home }).elevenKey(), null)
  assert.equal(createVoiceKeys({ env: { ELEVENLABS_API_KEY: '' }, homedir: () => home }).elevenKey(), null, 'blank is unset')
  assert.equal(createVoiceKeys({ env: {}, homedir: () => withHome(t) }).elevenKey(), null)
})

test('Deepgram key: the environment only, trimmed; blank or unusable is none', (t) => {
  const home = withHome(t)
  const dg = (v) => createVoiceKeys({ env: { DEEPGRAM_API_KEY: v }, homedir: () => home }).deepgramKey()
  assert.equal(dg(' abc123 '), 'abc123')
  assert.equal(dg(''), null)
  assert.equal(dg(undefined), null)
  assert.equal(dg('has space'), null)
  assert.equal(dg('"quoted"'), null)
})

test('recognition engine: Deepgram over ElevenLabs; JARVIS_STT pins one, and a pinned one without its key is none', (t) => {
  const home = withHome(t)
  const engine = (env) => createVoiceKeys({ env, homedir: () => home }).sttEngine()
  const both = { DEEPGRAM_API_KEY: 'dg', ELEVENLABS_API_KEY: 'el' }
  assert.equal(engine({}), null)
  assert.equal(engine(both), 'deepgram')
  assert.equal(engine({ ELEVENLABS_API_KEY: 'el' }), 'elevenlabs')
  assert.equal(engine({ ...both, JARVIS_STT: ' ElevenLabs ' }), 'elevenlabs')
  assert.equal(engine({ ...both, JARVIS_STT: 'deepgram' }), 'deepgram')
  assert.equal(engine({ ELEVENLABS_API_KEY: 'el', JARVIS_STT: 'deepgram' }), null)
  assert.equal(engine({ DEEPGRAM_API_KEY: 'dg', JARVIS_STT: 'elevenlabs' }), null)
  assert.equal(engine({ ...both, JARVIS_STT: 'whisper' }), 'deepgram', 'an unknown pin is no pin')
})

test('the voice keys are read on every call, not once', (t) => {
  const home = withHome(t)
  const env = {}
  const keys = createVoiceKeys({ env, homedir: () => home })
  assert.equal(keys.sttEngine(), null)
  env.DEEPGRAM_API_KEY = 'dg'
  assert.equal(keys.sttEngine(), 'deepgram')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { elevenlabs: { env: { ELEVENLABS_API_KEY: 'later' } } } }))
  assert.equal(keys.elevenKey(), null, 'a config edit cannot supply the key')
  env.ELEVENLABS_API_KEY = ' live '
  assert.equal(keys.elevenKey(), 'live')
})

test('computer roots: the project, then JARVIS_PC_ROOTS on ";", trimmed, empties dropped', () => {
  assert.deepEqual(pcRoots({}, '/proj'), ['/proj'])
  assert.deepEqual(pcRoots({ JARVIS_PC_ROOTS: ' C:\\a ; ;D:\\b;' }, '/proj'), ['/proj', 'C:\\a', 'D:\\b'])
})

test('file roots: home, the temp folder, /tmp, then JARVIS_FILE_ROOTS on ",", each realpath\'d, or resolved when missing', (t) => {
  const home = withHome(t)
  const extra = join(home, 'pictures')
  mkdirSync(extra)
  const missing = join(home, 'not-there')
  const roots = fileRoots({ JARVIS_FILE_ROOTS: ` ${extra} ,, ${missing} ` }, { homedir: () => home, tmpdir: () => home })
  const real = (p) => {
    try {
      return realpathSync(p)
    } catch {
      return resolve(p)
    }
  }
  assert.deepEqual(roots, [realpathSync(home), realpathSync(home), real('/tmp'), realpathSync(extra), resolve(missing)])
})

const profileSource = readFileSync(new URL('../bridge/modelLink.mjs', import.meta.url), 'utf8')
const profileCode = profileSource.slice(profileSource.indexOf('const canonical ='), profileSource.indexOf('/**\n * `claude auth status')).replaceAll('export ', '')

function profile(home, env) {
  return loadSource(profileCode, 'resolveProfile(env, { home: homedir() })', {
    env, homedir: () => home, join, resolve, realpathSync, mkdtempSync, tmpdir: () => home,
  })
}

test('one explicitly configured service profile wins, and backup lists are ignored', (t) => {
  const home = withHome(t)
  const dir = join(home, 'service')
  assert.deepEqual(profile(home, { CLAUDE_CONFIG_DIR: ` ${dir} `, JARVIS_CLAUDE_BACKUP_DIR: '/a:/b' }), { dir, source: 'service', refused: false })
  assert.equal(existsSync(dir), false, 'the resolver does not create owner-specified paths')
})

test('no explicit profile gives a fresh empty directory even when backups are set', (t) => {
  const home = withHome(t)
  const a = profile(home, { JARVIS_CLAUDE_BACKUP_DIR: '/a:/b' })
  const b = profile(home, {})
  assert.equal(a.source, 'empty')
  assert.equal(a.refused, false)
  assert.notEqual(a.dir, b.dir)
  assert.deepEqual(readDir(a.dir), [])
})

test('the default profile is refused under equivalent path spellings', (t) => {
  const home = withHome(t)
  const defaultDir = join(home, '.claude')
  mkdirSync(defaultDir)
  for (const dir of [defaultDir, defaultDir + '/', join(home, 'child', '..', '.claude'), '/root/.claude']) {
    const p = profile(home, { CLAUDE_CONFIG_DIR: dir })
    assert.equal(p.source, 'refused-default')
    assert.equal(p.refused, true)
    assert.notEqual(p.dir, defaultDir)
    assert.deepEqual(readDir(p.dir), [])
  }
})

test('a configured MCP account cannot become the service login', (t) => {
  const home = withHome(t, () => ({ oauthAccount: { accountUuid: 'private-account' } }))
  const p = profile(home, {})
  assert.equal(p.source, 'empty')
  assert.deepEqual(readDir(p.dir), [])
  assert.doesNotMatch(JSON.stringify(p), /private-account/)
})

test('whitespace profile configuration never selects a backup', (t) => {
  const home = withHome(t)
  const p = profile(home, { CLAUDE_CONFIG_DIR: '  ', JARVIS_CLAUDE_BACKUP_DIR: join(home, 'backup') })
  assert.equal(p.source, 'empty')
  assert.deepEqual(readDir(p.dir), [])
})

test('the SDK receives only the resolved profile and the environment login is explicit', () => {
  assert.match(serverSource, /const PROFILE = resolveProfile\(process\.env\)/)
  assert.match(serverSource, /AGENT_ENV\.CLAUDE_CONFIG_DIR = PROFILE\.dir/)
  assert.match(serverSource, /const ENV_LOGIN = process\.env\.JARVIS_CLAUDE_ALLOW_ENV_LOGIN === '1'/)
  assert.doesNotMatch(serverSource, /JARVIS_CLAUDE_BACKUP_DIR/)
})

test('profile resolution does not read OAuth account identifiers or credentials', (t) => {
  const home = withHome(t)
  const dir = join(home, 'service')
  mkdirSync(dir)
  for (const data of ['{broken', '{"oauthAccount":{"accountUuid":"secret-account"},"token":"secret-token"}']) {
    writeFileSync(join(dir, '.claude.json'), data)
    assert.deepEqual(profile(home, { CLAUDE_CONFIG_DIR: dir }), { dir, source: 'service', refused: false })
  }
})

test('a symlink cannot select the default login', (t) => {
  const home = withHome(t)
  const target = join(home, '.claude')
  const alias = join(home, 'service')
  mkdirSync(target)
  symlinkSync(target, alias, 'junction')
  const p = profile(home, { CLAUDE_CONFIG_DIR: alias })
  assert.equal(p.refused, true)
  assert.notEqual(p.dir, alias)
  assert.deepEqual(readDir(p.dir), [])
})
