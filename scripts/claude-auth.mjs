#!/usr/bin/env node
/**
 * One procedure for the owner over two independent Claude sign-ins: Claude Code (the developer) and the JARVIS engine.
 *
 *   node scripts/claude-auth.mjs status                          what both profiles say; no address, no token
 *   node scripts/claude-auth.mjs login  [all|developer|engine]   official `claude auth login`, one profile after another
 *   node scripts/claude-auth.mjs logout [all|developer|engine]   official `claude auth logout`
 *
 * No credentials file is opened or copied: each profile keeps its own sign-in, history, settings and sessions, and
 * only the unmodified Claude Code binaries touch the logins. `status` and the end of `login`/`logout` save a summary
 * without secrets for the knowledge panel.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clearStop, isDefaultProfile, modelStateFile } from '../bridge/modelLink.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const authStatusFile = (env = process.env, home = homedir()) =>
  env.JARVIS_CLAUDE_AUTH_STATUS_FILE?.trim() || join(home, '.jarvis', 'claude-auth-status.json')

/** The folder the running service really uses; never guessed. */
function serviceProfile(env) {
  if (env.JARVIS_CLAUDE_ENGINE_DIR?.trim()) return env.JARVIS_CLAUDE_ENGINE_DIR.trim()
  try {
    const out = execFileSync('systemctl', ['show', '-p', 'Environment', '--value', 'jarvis-bridge'], { encoding: 'utf8' })
    return out.split(/\s+/).find((v) => v.startsWith('CLAUDE_CONFIG_DIR='))?.slice(18) ?? null
  } catch {
    return null
  }
}

export function profiles(env = process.env, home = homedir()) {
  const engine = serviceProfile(env)
  return [
    // The developer's profile is Claude Code's default one, so CLAUDE_CONFIG_DIR stays unset for it.
    { id: 'developer', name: 'Claude Code (разработчик)', bin: env.JARVIS_CLAUDE_DEV_BIN || 'claude', dir: null, credentials: join(home, '.claude') },
    { id: 'engine', name: 'Движок JARVIS', bin: env.JARVIS_CLAUDE_ENGINE_BIN || join(ROOT, 'node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude'),
      dir: engine && !isDefaultProfile(engine, home) ? engine : null, credentials: engine, refused: !engine || isDefaultProfile(engine, home) },
  ]
}

/** Only what Claude Code needs: no key or token from the caller's shell or session reaches a sign-in. */
export function childEnv(profile, env = process.env) {
  const child = {}
  for (const k of ['PATH', 'HOME', 'TERM', 'LANG', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) if (env[k]) child[k] = env[k]
  if (profile.dir) child.CLAUDE_CONFIG_DIR = profile.dir
  return child
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

const ask = (profile, env) => new Promise((done) => {
  execFile(profile.bin, ['auth', 'status', '--json'], { cwd: tmpdir(), timeout: 20_000, env: childEnv(profile, env) }, (_, stdout) => {
    try {
      done(JSON.parse(stdout))
    } catch {
      done(null)
    }
  })
})

/** One profile's state. `account` is a digest used only to compare the two; it is never printed or saved. */
export async function inspect(profile, { env = process.env, home = homedir() } = {}) {
  const base = { id: profile.id, name: profile.name, loggedIn: null, method: null, subscription: null, expiresAt: null, signedInAt: null, stop: null, lastOkAt: null }
  if (profile.refused) return { ...base, state: 'profile-not-set', needsLogin: true }
  const file = join(profile.credentials, '.credentials.json')
  if (existsSync(file)) base.signedInAt = statSync(file).mtime.toISOString()
  if (profile.id === 'engine') {
    const saved = readJson(modelStateFile(env, home))
    base.stop = saved?.stop?.code ?? null
    base.lastOkAt = saved?.lastOkAt ?? null
  }
  // A stopped engine is not asked: the question itself would go to Anthropic on a refused login.
  if (base.stop) return { ...base, state: 'stopped', needsLogin: true }
  const r = await ask(profile, env)
  if (!r) return { ...base, state: 'check-failed', needsLogin: null }
  const who = r.orgId || r.email
  return {
    ...base,
    loggedIn: r.loggedIn === true,
    method: r.authMethod ?? null,
    subscription: r.subscriptionType ?? null,
    expiresAt: r.loginExpiresAt ?? null,
    state: r.loggedIn === true ? 'signed-in' : 'signed-out',
    needsLogin: r.loggedIn !== true,
    account: who ? createHash('sha256').update(String(who)).digest('hex') : null,
  }
}

export const sameAccount = (rows) => {
  const seen = rows.map((r) => r.account).filter(Boolean)
  return seen.length < 2 ? null : new Set(seen).size === 1
}

export function save(rows, { env = process.env, home = homedir(), now = () => new Date().toISOString() } = {}) {
  const file = authStatusFile(env, home)
  const data = { checkedAt: now(), sameAccount: sameAccount(rows), profiles: rows.map(({ account, ...row }) => row) }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  return data
}

export async function status(options = {}) {
  const rows = []
  for (const p of profiles(options.env, options.home)) rows.push(await inspect(p, options))
  return { rows, data: save(rows, options) }
}

const run = (profile, args, env) => new Promise((done) => {
  spawn(profile.bin, args, { cwd: tmpdir(), stdio: 'inherit', env: childEnv(profile, env) })
    .on('error', () => done(false))
    .on('exit', (code) => done(code === 0))
})

const chosen = (target, env, home) => {
  if (!['all', 'developer', 'engine'].includes(target)) throw new Error('target: all, developer or engine')
  return profiles(env, home).filter((p) => target === 'all' || p.id === target)
}

/**
 * Signs the chosen profiles in. The engine's stop is lifted only when its new sign-in succeeded, the two profiles are
 * not on different accounts, and the stop was about the login itself (a check by Anthropic stays for the owner).
 */
export async function login(target = 'all', { env = process.env, home = homedir(), say = console.log } = {}) {
  const done = {}
  for (const p of chosen(target, env, home)) {
    if (p.refused) throw new Error('Профиль движка не задан у службы: вход не выполняется.')
    say(`\n=== ${p.name}: войдите в аккаунт Claude по ссылке ниже ===`)
    done[p.id] = await run(p, ['auth', 'login', '--claudeai'], env)
  }
  const file = modelStateFile(env, home)
  const saved = readJson(file)
  let unblocked = false
  if (done.engine) {
    const engine = profiles(env, home).find((p) => p.id === 'engine')
    const developer = profiles(env, home).find((p) => p.id === 'developer')
    // Asked directly: the saved stop is exactly what a fresh sign-in is meant to answer.
    const answers = [await ask(engine, env), await ask(developer, env)]
    const ids = answers.map((r) => r?.loggedIn && (r.orgId || r.email)).filter(Boolean)
    if (ids.length === 2 && ids[0] !== ids[1]) say('ВНИМАНИЕ: профили вошли в разные аккаунты. Остановка движка не снята.')
    else if (answers[0]?.loggedIn && saved?.stop?.code === 'unauthorized') {
      clearStop({ file, reason: 'new sign-in through claude-auth' })
      unblocked = true
      say('Остановка движка из-за входа снята.')
    }
  }
  const { rows } = await status({ env, home })
  return { done, unblocked, rows }
}

export async function logout(target = 'all', { env = process.env, home = homedir() } = {}) {
  const done = {}
  for (const p of chosen(target, env, home)) if (!p.refused) done[p.id] = await run(p, ['auth', 'logout'], env)
  return { done, rows: (await status({ env, home })).rows }
}

const print = (rows) => {
  for (const r of rows) {
    console.log(`${r.name}: ${r.state}${r.subscription ? `, подписка ${r.subscription}` : ''}${r.expiresAt ? `, вход до ${r.expiresAt}` : ''}${r.stop ? `, остановка: ${r.stop}` : ''}${r.needsLogin ? ' — нужен вход' : ''}`)
  }
  if (sameAccount(rows) === false) console.log('ВНИМАНИЕ: профили вошли в разные аккаунты.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd = 'status', target = 'all'] = process.argv.slice(2)
  try {
    if (cmd === 'status') print((await status()).rows)
    else if (cmd === 'login') print((await login(target)).rows)
    else if (cmd === 'logout') print((await logout(target)).rows)
    else throw new Error('usage: claude-auth.mjs status | login [target] | logout [target]')
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
