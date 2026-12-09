/**
 * Agent adapter: Google Antigravity CLI (`agy`) on the owner's free Google sign-in («Google OAuth», no API key, nothing paid).
 * It replaced Gemini CLI, whose free individual sign-in Google moved to Antigravity on 18.06.2026.
 *
 * It does development tasks of the lead developer (Claude): code, fixes, tests, reviews, research — in the job's own folder,
 * a copy of only the files Claude gave. Its own slot (another account than Codex): its task and a Codex task run at once.
 *
 * - The binary is root's (installed by root, set AGY_BIN), its self-update is off: a task cannot replace it.
 * - The sign-in is a file (AGY_CLI_FORCE_FILE_TOKEN_STORAGE; there is no keyring on the server) in its own HOME,
 *   ./data/agents/agy, made once by the owner (/usr/local/sbin/jarvis-agy-login).
 * - Isolation: all tools are approved (it must edit and run tests unattended), so it runs inside bubblewrap — the system
 *   read-only, writable only its HOME and the job's folder; the hub's data, Codex's sign-in and the local service sockets are
 *   not there at all. Read-only tasks also run in its plan mode.
 * - It never retries by itself. A limit rests it (the hub hands the task to Codex); Google refusing the account
 *   («not eligible … in your location») puts it on hold until the owner clears it: asking again would change nothing.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { AUTH_RE, LIMIT_RE } from './limits.mjs'
import { HIDDEN_FROM_HELPERS } from './codex.mjs'

const HOME = process.env.AGY_AGENT_HOME || './data/agents/agy'
const BIN = process.env.AGY_BIN || 'agy'
const BWRAP = process.env.AGY_BWRAP || './agents/runtime/bwrap-bin/bwrap'
/** What a task never sees: the hub's data and Codex's sign-in (all of /var, /opt and other projects but its own HOME and task folder), local sockets. */
// The same trees Codex never sees, except all of /run: this CLI needs the network, and name resolution lives there.
const HIDDEN = (process.env.AGY_HIDDEN || [...HIDDEN_FROM_HELPERS.filter((p) => p !== '/run'), './run', '/run/yug-orch', './run'].join(',')).split(',').filter(Boolean)
const TIMEOUT_MS = Number(process.env.AGY_TASK_TIMEOUT_MS || 1_200_000)
const MODEL = process.env.AGY_MODEL || ''
/** One argument of the command line holds at most 128 KiB. */
const PROMPT_MAX_BYTES = 120_000

const INELIGIBLE_RE = /not eligible|not (currently )?available in your (location|country|region)|eligibility check failed/i
const token = () => existsSync(join(HOME, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))

/** The run inside bubblewrap; AGY_BWRAP=off only for a test stand. */
function command(work, args) {
  if (BWRAP === 'off') return [BIN, args]
  const hide = HIDDEN.filter((p) => existsSync(p)).flatMap((p) => ['--tmpfs', p])
  return [BWRAP, [
    // the hub's own systemd hardening forbids mounting a new /proc: the existing one is bound (no separate pid namespace)
    '--die-with-parent', '--unshare-ipc', '--new-session',
    '--ro-bind', '/', '/', '--dev', '/dev', '--ro-bind', '/proc', '/proc', '--tmpfs', '/tmp',
    ...hide,
    // the CLI itself lives in a hidden tree: only its own folder comes back, read-only
    '--ro-bind-try', dirname(BIN), dirname(BIN),
    '--bind', HOME, HOME,
    '--bind', work, work,
    '--chdir', work,
    '--', BIN, ...args,
  ]]
}

/** What the CLI answered: its JSON envelope (status, response, error, usage), or null. */
function envelope(out) {
  for (let i = out.lastIndexOf('{"conversation_id"'); i >= 0; i = out.lastIndexOf('{"conversation_id"', i - 1)) {
    try {
      return JSON.parse(out.slice(i))
    } catch {}
  }
  try {
    return JSON.parse(out.slice(out.indexOf('{')))
  } catch {
    return null
  }
}

export const antigravity = {
  id: 'antigravity',
  title: 'Antigravity CLI (Google, бесплатный вход)',
  role: 'executor',
  slot: 'antigravity',
  capabilities: ['code'],
  delegation: ['code'],
  /** Without asking it: installed and signed in. */
  canRun: () => existsSync(BIN) && token(),
  async status() {
    const available = existsSync(BIN)
    return { available, loggedIn: available ? token() : false, auth: 'google-login', apiKey: false }
  },
  /**
   * @param {{prompt: string, work: string, readOnly?: boolean, timeoutMs?: number}} task
   * @returns {Promise<{ok: true, seconds: number, usage: any, text: string} | {ok: false, kind: string, error: string, detail?: string, text?: string}>}
   */
  async code(task, ctx = {}) {
    if (!token()) return { ok: false, kind: 'unauthorized', error: 'Antigravity: нет входа в Google (нужен однократный вход владельца).' }
    if (Buffer.byteLength(task.prompt) > PROMPT_MAX_BYTES) return { ok: false, kind: 'failed', error: 'Antigravity: задача слишком длинная для командной строки.' }
    const started = Date.now()
    const limitMs = task.timeoutMs ?? TIMEOUT_MS
    const args = ['-p', task.prompt, '--output-format', 'json', '--print-timeout', `${Math.round(limitMs / 1000)}s`,
      ...(task.readOnly ? ['--mode', 'plan'] : ['--mode', 'auto', '--dangerously-skip-permissions']), ...(MODEL ? ['--model', MODEL] : [])]
    const [cmd, argv] = command(task.work, args)
    return await new Promise((resolve) => {
      const child = spawn(cmd, argv, {
        cwd: task.work,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { HOME, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      })
      const killTree = (sig) => {
        try {
          process.kill(-child.pid, sig)
        } catch {
          try {
            child.kill(sig)
          } catch {}
        }
      }
      ctx.onChild?.({ kill: (sig = 'SIGTERM') => { killTree(sig); setTimeout(() => killTree('SIGKILL'), 5000).unref() } })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => {
        if (out.length < 4_000_000) out += d
      })
      child.stderr.on('data', (d) => {
        if (err.length < 400_000) err += d
      })
      let timedOut = false
      // its own --print-timeout ends the turn; this is the backstop
      const timer = setTimeout(() => {
        timedOut = true
        killTree('SIGKILL')
      }, limitMs + 60_000)
      child.on('error', (e) => {
        clearTimeout(timer)
        resolve({ ok: false, kind: 'failed', error: `Не удалось запустить Antigravity: ${e.message}` })
      })
      child.on('close', (code, sig) => {
        clearTimeout(timer)
        const seconds = Math.round((Date.now() - started) / 100) / 10
        const j = envelope(out)
        const text = typeof j?.response === 'string' ? j.response.slice(0, 60_000) : ''
        const usage = j?.usage ?? null
        const ok = code === 0 && j?.status === 'SUCCESS'
        const bad = `${j?.error ?? ''} ${ok ? '' : err}`.slice(-4000)
        if (timedOut) return resolve({ ok: false, kind: 'timeout', error: `Antigravity не уложился в ${Math.round(limitMs / 60000)} мин, задача остановлена.`, text })
        if (ok) return resolve({ ok: true, seconds, usage, text })
        if (INELIGIBLE_RE.test(bad)) return resolve({ ok: false, kind: 'ineligible', error: 'Antigravity: Google не обслуживает этот аккаунт в регионе сервера («not eligible … in your location»).', detail: bad })
        if (LIMIT_RE.test(bad)) return resolve({ ok: false, kind: 'limit', error: 'Antigravity: исчерпана бесплатная квота Google.', detail: bad, text })
        if (AUTH_RE.test(bad) || /authentication required|not signed in/i.test(bad)) return resolve({ ok: false, kind: 'unauthorized', error: 'Вход Antigravity в Google отклонён: нужен повторный вход владельца.', detail: bad })
        const why = j?.status === 'TIMEOUT' || /timeout|timed out/i.test(bad) ? 'timeout' : 'failed'
        resolve({ ok: false, kind: why, error: `Antigravity завершился (${j?.status ?? `код ${code ?? sig}`}). ${bad.trim().slice(-300)}`, text })
      })
    })
  },
}
