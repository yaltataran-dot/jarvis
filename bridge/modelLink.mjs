/**
 * Whether Claude can answer JARVIS, told apart in three: a login was found, the model was reached, and how the last
 * attempt ended. A login on disk proves only the first. The login is whatever Claude Code holds in the folder set for the
 * service; this module chooses nothing and never tries another.
 *
 * A refusal (401, 403) stops the questions until the owner clears it (scripts/model-link.mjs). A limit (429) holds them until
 * its time. Both are kept in a file, so a restart neither forgets them nor spends a request finding out again; moving the
 * service to another folder does not lift them either. This module opens no credentials file.
 */

import { execFile } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const VERIFICATION = /can't receive replies from Claude|Verification Portal/i
const canonical = (p) => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export const modelStateFile = (env = process.env, home = homedir()) => env.JARVIS_MODEL_STATE_FILE?.trim() || join(home, '.jarvis', 'model-link.json')

/** Claude Code's default folder, by any path or link that leads to it. */
export function isDefaultProfile(dir, home = homedir()) {
  const c = canonical(dir)
  return c === canonical(join(home, '.claude')) || c === canonical('/root/.claude')
}

/**
 * The folder Claude Code runs on. Unset, or the default one: an empty folder, so that no login is ever picked up from there.
 * The default folder is refused outright, not merely avoided, and the status says so.
 */
export function resolveProfile(env = process.env, { home = homedir() } = {}) {
  const raw = env.CLAUDE_CONFIG_DIR?.trim()
  const empty = () => mkdtempSync(join(tmpdir(), 'jarvis-no-login-'))
  if (!raw) return { dir: empty(), source: 'empty', refused: false }
  if (isDefaultProfile(raw, home)) return { dir: empty(), source: 'refused-default', refused: true }
  return { dir: raw, source: 'service', refused: false }
}

/**
 * `claude auth status --json`. A login held in the environment counts only where the owner has allowed one.
 * Not silent: with a login there it asks Anthropic for the profile on that login, so it is never run while the questions are stopped.
 */
export function authStatus(configDir, { bin = 'claude', timeoutMs = 15_000, env = process.env, envLogin = false } = {}) {
  return new Promise((done) => {
    const child = { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? homedir(), CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...(env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS } : {}) }
    if (envLogin) for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) if (env[k]) child[k] = env[k]
    execFile(bin, ['auth', 'status', '--json'], { cwd: tmpdir(), timeout: timeoutMs, env: child }, (error, stdout) => {
      try {
        done(JSON.parse(stdout))
      } catch {
        done({ failed: error?.killed ? 'timeout' : 'unreadable' })
      }
    })
  })
}

/** What a failed turn says about the login. Reads the text; keeps only the verdict, never the words. */
export function classifyFailure({ status, error, text = '' } = {}) {
  if (status === 403 || VERIFICATION.test(text) || error === 'oauth_org_not_allowed') return { stop: 'restricted', reason: VERIFICATION.test(text) ? 'anthropic-verification' : `refused-${status ?? error}` }
  if (status === 401 || error === 'authentication_failed') return { stop: 'unauthorized', reason: `login-refused-${status ?? 'none'}` }
  if (status === 429 || error === 'rate_limit') return { stop: null, reason: 'usage-limit' }
  return { stop: null, reason: status ? `failed-${status}` : 'failed' }
}

const MESSAGES = {
  ru: {
    'no-login': 'Claude не подключён: вход в Claude Code на сервере не найден.',
    'default-profile-refused': 'Claude не подключён: служба указывает на профиль по умолчанию, он запрещён для JARVIS.',
    'state-unreadable': 'Запросы к Claude остановлены: не удалось прочитать сохранённое состояние.',
    verification: 'Аккаунт Claude ограничен Anthropic: нужна верификация на портале Anthropic. Запросы к Claude остановлены.',
    restricted: 'Anthropic отказал этому аккаунту в доступе (403). Запросы к Claude остановлены.',
    unauthorized: 'Claude не принял вход (401). Нужен новый вход на сервере. Запросы к Claude остановлены.',
    'login-found': 'Вход найден, ответ модели ещё не проверен.',
    'last-failed': 'Вход найден, последняя попытка завершилась ошибкой.',
    limited: 'Лимит запросов Claude исчерпан, запросы ждут его окончания.',
  },
  en: {
    'no-login': 'Claude is not connected: no Claude Code login was found on the server.',
    'default-profile-refused': 'Claude is not connected: the service points at the default profile, which JARVIS may not use.',
    'state-unreadable': 'Questions to Claude are stopped: the saved state could not be read.',
    verification: 'Anthropic has restricted this Claude account: it needs verifying on the Anthropic portal. Questions to Claude are stopped.',
    restricted: 'Anthropic refused this account (403). Questions to Claude are stopped.',
    unauthorized: 'Claude refused the login (401). It needs signing in again on the server. Questions to Claude are stopped.',
    'login-found': 'A login was found; a reply from the model has not been seen yet.',
    'last-failed': 'A login was found; the last attempt failed.',
    limited: 'The Claude usage limit is reached; questions wait for it to end.',
  },
}

/** The journal beside the state file: what happened and when, never the words of a refusal. Kept to about a megabyte, twice. */
export const journalFile = (stateFile) => `${stateFile.replace(/\.json$/, '')}.log`
export function journal(stateFile, entry) {
  if (!stateFile) return
  const file = journalFile(stateFile)
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    try {
      if (statSync(file).size > 1_000_000) renameSync(file, `${file}.1`)
    } catch {}
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    chmodSync(file, 0o600)
  } catch {}
}

const emptyState = () => ({ version: 1, profile: null, stop: null, limit: null, lastAttempt: null, lastOkAt: null })

function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flush: true })
  renameSync(tmp, file)
}

function readState(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? emptyState() : null
  }
  try {
    const s = JSON.parse(raw)
    return s?.version === 1 ? { ...emptyState(), ...s } : null
  } catch {
    return null
  }
}

/** The owner's act, after Anthropic's decision or a new sign-in. The next question then shows whether it holds. */
export function clearStop({ file, reason, now = () => new Date().toISOString() }) {
  if (!reason?.trim()) throw new Error('a reason is required')
  const s = readState(file) ?? emptyState()
  const was = s.stop
  const at = now()
  saveState(file, { ...s, stop: null, lastClear: { at, reason: reason.trim(), was: was?.code ?? null } })
  journal(file, { at, event: 'cleared', was: was?.code ?? null, reason: reason.trim() })
  return was
}

export function createModelLink({ configDir, profileRefused = false, stateFile, lang = 'ru', runStatus = authStatus, now = () => new Date().toISOString(), clock = () => Date.now(), log = () => {} }) {
  const say = MESSAGES[lang === 'en' ? 'en' : 'ru']
  const profile = canonical(configDir)
  let auth = { found: false, method: null, checkedAt: null, failed: null }
  let state = emptyState()
  let unreadable = false
  let persisted = true
  let seen = null
  let lastRefresh = 0

  const signature = () => {
    try {
      const st = statSync(stateFile)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return 'none'
    }
  }
  /** Reads the file when it changed: this is how the owner's clearing reaches a running service. */
  const sync = () => {
    if (!stateFile) return
    const sig = signature()
    if (sig === seen) return
    seen = sig
    const s = readState(stateFile)
    if (!s) {
      unreadable = true
      journal(stateFile, { at: now(), event: 'state-unreadable' })
      return log('[model] saved state unreadable: questions stopped')
    }
    const lifted = state.stop && !s.stop
    const wasUnreadable = unreadable
    unreadable = false
    if (lifted) log('[model] stop cleared by the owner')
    state = s
    if (lifted || wasUnreadable) void refresh()
    // What was seen of another folder says nothing about this one. A stop and a limit stay.
    if (state.profile !== profile) {
      state.lastAttempt = null
      state.lastOkAt = null
    }
  }
  const save = () => {
    state.profile = profile
    if (!stateFile) return
    try {
      saveState(stateFile, state)
      persisted = true
      seen = signature()
    } catch (e) {
      persisted = false
      log(`[model] state not saved: ${e.code ?? 'error'}`)
    }
  }
  const limit = () => (state.limit && clock() < state.limit.until ? state.limit : null)
  /** Asks Claude Code whether a login is there. That proves nothing about the model and lifts no stop; while stopped it does not ask at all. */
  const refresh = async () => {
    lastRefresh = clock()
    sync()
    if (profileRefused || unreadable || state.stop) return false
    const r = await runStatus(configDir)
    const was = auth.found
    auth = r?.failed ? { ...auth, failed: r.failed, checkedAt: now() } : { found: r?.loggedIn === true, method: r?.authMethod ?? null, checkedAt: now(), failed: null }
    if (was !== auth.found) log(`[model] login ${auth.found ? 'found' : 'not found'}`)
    return auth.found
  }
  const stopMessage = (s) => (s.reason === 'anthropic-verification' ? say.verification : say[s.code])

  sync()

  return {
    refresh,
    /** The timer's look: only while there is no login to ask on. */
    lookForLogin() {
      sync()
      return auth.found ? Promise.resolve(true) : refresh()
    },
    /** A question found no login: look again, at most every half minute, so that a sign-in shows soon. */
    refreshSoon() {
      if (clock() - lastRefresh >= 30_000) void refresh()
    },
    /** Why no question may go out now, a limit apart; null when one may. */
    blockedReason() {
      sync()
      if (profileRefused) return { code: 'default-profile-refused', reason: 'default-profile', message: say['default-profile-refused'] }
      if (unreadable) return { code: 'state-unreadable', reason: 'state-unreadable', message: say['state-unreadable'] }
      if (state.stop) return { code: state.stop.code, reason: state.stop.reason, message: stopMessage(state.stop) }
      if (!auth.found) return { code: 'no-login', reason: auth.failed ? `status-check-${auth.failed}` : 'not-signed-in', message: say['no-login'] }
      return null
    },
    /** A session opens only when a question could follow it. */
    mayOpenSession() {
      return !this.blockedReason() && !limit()
    },
    /** The limit found in the file at start, for the service's own hold. */
    savedLimit() {
      sync()
      return limit()
    },
    reportOk() {
      sync()
      const at = now()
      state.lastAttempt = { at, ok: true, status: null, reason: null }
      state.lastOkAt = at
      state.limit = null
      save()
    },
    /** A failed turn. It may stop the questions; it never tries anything else. */
    reportFailure(failure = {}) {
      sync()
      const { stop, reason } = classifyFailure(failure)
      state.lastAttempt = { at: now(), ok: false, status: failure.status ?? null, reason }
      journal(stateFile, { at: state.lastAttempt.at, event: 'failed', status: failure.status ?? null, reason, ...(failure.until ? { until: new Date(failure.until).toISOString() } : {}) })
      if (stop) {
        // A first word from the retry notice can be sharpened by the result; a stop is never softened.
        const sharper = !state.stop || (stop === 'restricted' && state.stop.code !== 'restricted') || (stop === state.stop.code && reason === 'anthropic-verification')
        if (sharper) {
          state.stop = { code: stop, reason, status: failure.status ?? null, at: now() }
          journal(stateFile, { at: state.stop.at, event: 'stopped', code: stop, reason })
          log(`[model] stopped: ${reason}`)
        }
      }
      if (reason === 'usage-limit' && failure.until) {
        const keep = limit()
        state.limit = keep && keep.until >= failure.until ? keep : { until: failure.until, clock: failure.clock ?? null }
      }
      save()
    },
    /** For /health: no account, no path, no credentials. */
    status() {
      const b = this.blockedReason()
      const held = limit()
      const a = state.lastAttempt
      const name = b?.code ?? (held ? 'limited' : !a ? 'login-found' : a.ok ? 'connected' : 'last-failed')
      return {
        // false: the page says there is no model. true: a reply was really seen. null: not known yet, or only waiting.
        available: b ? false : name === 'connected' ? true : null,
        canAsk: !b && !held,
        state: name,
        // null: not asked, because asking is itself a request on a stopped login.
        auth: { found: auth.checkedAt ? auth.found : b && b.code !== 'no-login' ? null : false, method: auth.method, checkedAt: auth.checkedAt },
        access: state.stop ? 'refused' : held ? 'limited' : a?.ok ? 'ok' : 'unknown',
        lastAttempt: a,
        lastOkAt: state.lastOkAt,
        stop: state.stop ? { code: state.stop.code, reason: state.stop.reason, at: state.stop.at } : null,
        limitUntil: held ? new Date(held.until).toISOString() : null,
        persisted,
        message: b?.message ?? (name === 'connected' ? null : say[name]),
      }
    },
  }
}
