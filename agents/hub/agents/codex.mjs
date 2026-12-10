/**
 * Agent adapter: OpenAI Codex CLI on the ChatGPT Plus sign-in (no API key), its own profile and its own system user.
 *
 * An adapter is {id, title, role, capabilities, status(), run(task, ctx)}. The hub knows nothing else about an agent,
 * so another one is one more file in this folder and one line in agents/index.mjs.
 *
 * What it does: one image per `codex exec` (the built-in image_generation tool), in Codex's own sandbox
 * (a permission profile, never the bypass flag). It never retries by itself: a failure is returned to the hub, which stops on
 * limits and sign-in errors.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, copyFileSync, cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { acquireProfileLock } from './profileLock.mjs'
import { AUTH_RE as CODE_AUTH_RE, LIMIT_RE as CODE_LIMIT_RE } from './limits.mjs'

const HOME = resolve(process.env.CODEX_AGENT_DIR || './data/codex')
const CODEX_HOME = join(HOME, 'home')
const WORK = join(HOME, 'work')
const BIN = process.env.CODEX_BIN || 'codex'
const TIMEOUT_MS = Number(process.env.CODEX_TASK_TIMEOUT_MS || 300_000)
/** A development task takes longer than a picture. */
const CODE_TIMEOUT_MS = Number(process.env.CODEX_CODE_TIMEOUT_MS || 1_200_000)

const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|quota|try again (in|at|after)|limit (reached|exceeded)/i
const AUTH_RE = /\b401\b|\b403\b|unauthori[sz]ed|not logged in|log ?in again|sign in again|token.*(expired|invalid|revoked)|refresh token/i

const env = () => ({
  PATH: process.env.CODEX_AGENT_PATH || '/usr/local/bin:/usr/bin:/bin',
  HOME,
  CODEX_HOME,
  LANG: 'C.UTF-8',
})

function pngsSince(dir, since) {
  const out = []
  const walk = (d) => {
    let names = []
    try {
      names = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of names) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.png$/i.test(e.name)) {
        const st = statSync(p)
        if (st.mtimeMs >= since - 1000) out.push({ p, m: st.mtimeMs })
      }
    }
  }
  walk(dir)
  return out.sort((a, b) => b.m - a.m)
}

function loginStatus() {
  return new Promise((resolve) => {
    const c = spawn(BIN, ['login', 'status'], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
    let o = ''
    c.stdout.on('data', (d) => (o += d))
    c.stderr.on('data', (d) => (o += d))
    const t = setTimeout(() => c.kill('SIGKILL'), 10_000)
    c.on('close', () => {
      clearTimeout(t)
      resolve(/logged in using chatgpt/i.test(o))
    })
    c.on('error', () => {
      clearTimeout(t)
      resolve(false)
    })
  })
}

/** Nothing of the server's own data is readable to a helper's commands (stage 4.6, owner TZ §19). */
// This server's own project folders are added to the list on the server; the public copy names only common ones.
export const HIDDEN_FROM_HELPERS = [
  '/var', '/opt', '/srv', '/home', '/mnt', '/media', '/run', '/usr/local/sbin',
  './config', './config-agents', '/etc/nginx', '/etc/ssh',
]
/**
 * Codex's permission profile for one run (instead of -s read-only/workspace-write, which let commands read the whole
 * disk): the system is readable, the server's data is not. A writing task gets its own folder back; a read-only task
 * gets no entry at all and runs from a copy outside the hidden trees (a "read" entry inside a hidden tree does not open
 * it in Codex 0.166, only "write" does). Checked with `codex sandbox` on the server 08.12.2026; no network by default.
 */
export function taskIsolation(work, readOnly) {
  // a path this machine does not have is left out: there is nothing to hide, and the sandbox could not mount over it
  const entries = [['":root"', 'read'], ...HIDDEN_FROM_HELPERS.filter((p) => existsSync(p)).map((p) => [JSON.stringify(p), 'deny']), ...(readOnly ? [] : [[JSON.stringify(work), 'write']])]
  return ['-c', 'default_permissions="jarvis_task"', '-c', `permissions.jarvis_task={filesystem={${entries.map(([k, v]) => `${k}="${v}"`).join(',')}}}`]
}

export function codexInstructionArgs(instructions) {
  return instructions ? ['-c', `developer_instructions=${JSON.stringify(instructions)}`] : []
}

export const codex = {
  id: 'codex',
  title: 'Codex (ChatGPT Plus)',
  role: 'executor',
  capabilities: ['images', 'code'],
  delegation: ['images', 'code'],
  registryMetadata: {
    type: 'cli', categories: ['images', 'code', 'fix', 'test', 'review', 'research', 'diagnose', 'analyze', 'docs', 'text'],
    tools: ['image-generation'], security: ['sandboxed'], unit: 'code-attempts', perDay: 40,
  },
  /** Without asking Codex: is there a sign-in at all (a refused one puts it on hold in the hub). */
  canRun: () => existsSync(join(CODEX_HOME, 'auth.json')),
  async status() {
    const loggedIn = existsSync(join(CODEX_HOME, 'auth.json')) ? await loginStatus() : false
    return { loggedIn, auth: 'chatgpt-plus', apiKey: false }
  },
  /**
   * @param {{prompt: string, outPng: string}} task  outPng: where the PNG is put when it was made
   * @param {{onChild?: (c: import('node:child_process').ChildProcess) => void}} ctx
   * @returns {Promise<{ok: true, seconds: number, usage: any} | {ok: false, kind: 'limit'|'unauthorized'|'busy'|'timeout'|'failed', error: string}>}
   */
  async run(task, ctx = {}) {
    const lock = acquireProfileLock(HOME)
    if (!lock) return { ok: false, kind: 'busy', error: 'Codex уже занят другим процессом.' }
    try {
      mkdirSync(WORK, { recursive: true, mode: 0o700 })
      const started = Date.now()
      const last = join(WORK, `last-${started}.txt`)
      // The picture is made by Codex's built-in tool and saved by Codex itself: its commands need no folder to write in.
      const cwd = join(tmpdir(), 'jarvis-image-cwd')
      mkdirSync(cwd, { recursive: true, mode: 0o700 })
      return await new Promise((resolve) => {
        // pictures for the model to see with the prompt (the brand style reference), as `--image=<file>`: one value each, so the
        // prompt's `-` is never taken for another image
        const images = (task.images ?? []).filter((p) => typeof p === 'string' && existsSync(p)).map((p) => `--image=${p}`)
        const child = spawn(
          BIN,
          ['exec', ...codexInstructionArgs(task.instructions), ...images, '--json', '--ephemeral', ...taskIsolation(cwd, true), '--skip-git-repo-check', '-C', cwd, '-o', last, '-'],
          { env: env(), stdio: ['pipe', 'pipe', 'pipe', lock.fd], detached: true, cwd },
        )
        // The whole process group goes: Codex starts its sandbox and tools as children.
        const killTree = (sig) => {
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
          try {
            process.kill(-child.pid, sig)
          } catch {
            try {
              child.kill(sig)
            } catch {}
          }
        }
        ctx.onChild?.({ kill: (sig = 'SIGTERM') => { killTree(sig); if (sig !== 'SIGKILL') setTimeout(() => killTree('SIGKILL'), 5000).unref() } })
        let events = ''
        let err = ''
        child.stdout.on('data', (d) => {
          ctx.onOutput?.()
          if (events.length < 2_000_000) events += d
        })
        child.stderr.on('data', (d) => {
          ctx.onOutput?.()
          if (err.length < 200_000) err += d
        })
        // a program that dies before reading its task must not take the hub with it (EPIPE)
        child.stdin.on('error', () => {})
        child.stdin.end(task.prompt)
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          killTree('SIGKILL')
        }, TIMEOUT_MS)
        child.on('error', (e) => {
          clearTimeout(timer)
          resolve({ ok: false, kind: 'failed', error: `Не удалось запустить Codex: ${e.message}` })
        })
        child.on('close', (code, sig) => {
          clearTimeout(timer)
          const seconds = Math.round((Date.now() - started) / 100) / 10
          // Only what Codex reports as failing is read for limits and sign-in; the instructions it reads along the way are not.
          let failures = ''
          let usage = null
          for (const line of events.split('\n')) {
            try {
              const j = JSON.parse(line)
              if (j.type === 'error' || j.type === 'turn.failed') failures += ` ${JSON.stringify(j.error ?? j.message ?? j)}`
              if (j.type === 'turn.completed') usage = j.usage ?? null
            } catch {}
          }
          const bad = `${failures} ${code === 0 ? '' : err}`
          if (timedOut) return resolve({ ok: false, kind: 'timeout', error: `Codex не ответил за ${Math.round(TIMEOUT_MS / 1000)} с, задача остановлена.` })
          if (LIMIT_RE.test(bad)) return resolve({ ok: false, kind: 'limit', error: 'Достигнут лимит подписки ChatGPT Plus.' })
          if (AUTH_RE.test(bad)) return resolve({ ok: false, kind: 'unauthorized', error: 'Вход Codex в ChatGPT отклонён: нужна повторная авторизация.' })
          if (code !== 0) return resolve({ ok: false, kind: 'failed', error: `Codex завершился с кодом ${code ?? sig}.` })
          const found = pngsSince(join(CODEX_HOME, 'generated_images'), started)
          if (!found.length) return resolve({ ok: false, kind: 'failed', error: 'Codex ответил, но новой картинки нет (встроенный генератор не был вызван).' })
          copyFileSync(found[0].p, task.outPng)
          // its last message (for a banner: the advertising copy it wrote), read from `-o last`
          let text = ''
          try {
            text = readFileSync(last, 'utf8').slice(0, 20_000)
            unlinkSync(last)
          } catch {}
          resolve({ ok: true, seconds, usage, text })
        })
      })
    } finally {
      lock.release()
    }
  },
  /**
   * A task of the lead developer (Claude): code, a fix, a test run, a review or research, in the job's own folder — a copy of
   * only the files Claude gave. Codex's sandbox: workspace-write (its folder only, no network for commands) or read-only.
   * @param {{prompt: string, work: string, last: string, readOnly?: boolean}} task
   * @returns {Promise<{ok: true, seconds: number, usage: any, text: string} | {ok: false, kind: string, error: string, detail?: string}>}
   */
  async code(task, ctx = {}) {
    const lock = acquireProfileLock(HOME)
    if (!lock) return { ok: false, kind: 'busy', error: 'Codex уже занят другим процессом.' }
    let copy = null
    try {
      const started = Date.now()
      if (task.readOnly) {
        copy = mkdtempSync(join(tmpdir(), 'jarvis-ro-'))
        cpSync(task.work, copy, { recursive: true })
      }
      const folder = copy ?? task.work
      return await new Promise((resolve) => {
        const child = spawn(
          BIN,
          ['exec', ...codexInstructionArgs(task.instructions), '--json', '--ephemeral', ...taskIsolation(folder, task.readOnly), '--skip-git-repo-check', '-C', folder, '-o', task.last, '-'],
          { env: env(), stdio: ['pipe', 'pipe', 'pipe', lock.fd], detached: true, cwd: folder },
        )
        const killTree = (sig) => {
          if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
          try {
            process.kill(-child.pid, sig)
          } catch {
            try {
              child.kill(sig)
            } catch {}
          }
        }
        ctx.onChild?.({ kill: (sig = 'SIGTERM') => { killTree(sig); if (sig !== 'SIGKILL') setTimeout(() => killTree('SIGKILL'), 5000).unref() } })
        let events = ''
        let err = ''
        child.stdout.on('data', (d) => {
          ctx.onOutput?.()
          if (events.length < 4_000_000) events += d
        })
        child.stderr.on('data', (d) => {
          ctx.onOutput?.()
          if (err.length < 200_000) err += d
        })
        // a program that dies before reading its task must not take the hub with it (EPIPE)
        child.stdin.on('error', () => {})
        child.stdin.end(task.prompt)
        let timedOut = false
        const limitMs = task.timeoutMs ?? CODE_TIMEOUT_MS
        const timer = setTimeout(() => {
          timedOut = true
          killTree('SIGKILL')
        }, limitMs)
        child.on('error', (e) => {
          clearTimeout(timer)
          resolve({ ok: false, kind: 'failed', error: `Не удалось запустить Codex: ${e.message}` })
        })
        child.on('close', (code, sig) => {
          clearTimeout(timer)
          const seconds = Math.round((Date.now() - started) / 100) / 10
          let failures = ''
          let usage = null
          for (const line of events.split('\n')) {
            try {
              const j = JSON.parse(line)
              if (j.type === 'error' || j.type === 'turn.failed') failures += ` ${JSON.stringify(j.error ?? j.message ?? j)}`
              if (j.type === 'turn.completed') usage = j.usage ?? null
            } catch {}
          }
          const bad = `${failures} ${code === 0 ? '' : err}`.slice(-4000)
          let text = ''
          try {
            text = readFileSync(task.last, 'utf8').slice(0, 60_000)
          } catch {}
          if (timedOut) return resolve({ ok: false, kind: 'timeout', error: `Codex не уложился в ${Math.round(limitMs / 60000)} мин, задача остановлена.`, text })
          if (CODE_LIMIT_RE.test(bad)) return resolve({ ok: false, kind: 'limit', error: 'Codex: достигнут лимит подписки ChatGPT Plus.', detail: bad, text })
          if (CODE_AUTH_RE.test(bad)) return resolve({ ok: false, kind: 'unauthorized', error: 'Вход Codex в ChatGPT отклонён: нужна повторная авторизация.', detail: bad })
          if (code !== 0) return resolve({ ok: false, kind: 'failed', error: `Codex завершился с кодом ${code ?? sig}. ${bad.trim().slice(-300)}`, text })
          resolve({ ok: true, seconds, usage, text })
        })
      })
    } finally {
      if (copy) rmSync(copy, { recursive: true, force: true })
      lock.release()
    }
  },
}
