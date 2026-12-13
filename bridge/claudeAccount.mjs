/**
 * The JARVIS engine's Claude account, managed from the owner's panel: disconnect, connect another allowed account
 * through Anthropic's own sign-in, check that it answers.
 *
 * Only the unmodified Claude Code binary signs in (`claude auth login`): it prints Anthropic's page, the owner signs in
 * there and copies the code back, and the code is handed to that process. No password or token passes through here, no
 * credentials file is opened or copied, and neither the code nor the sign-in address is ever logged.
 *
 * A new sign-in goes into its own folder. The working account is replaced only when the new one is on the allowed list
 * and has answered a test question; if the bridge does not come back healthy, the previous folder is put back.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const URL_LINE = /https:\/\/(?:claude\.com|claude\.ai|platform\.claude\.com|console\.anthropic\.com)\/\S*oauth\/authorize\?\S+/
const CODE = /^[A-Za-z0-9_-]{8,200}(#[A-Za-z0-9_-]{8,200})?$/
/** Carried over to a new profile: the engine's settings and history, never anything that says who is signed in. */
const CARRIED = ['settings.json', 'skills', 'plugins', 'projects', 'history.jsonl']

export class AccountError extends Error {
  constructor(code, message, status = 409) {
    super(message)
    this.code = code
    this.status = status
  }
}

export const emailDigest = (email) => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex')
export const maskEmail = (email) => {
  const [name, domain] = String(email ?? '').split('@')
  return domain ? `${name.slice(0, 2)}***@${domain}` : null
}

/**
 * The allowed accounts: a root-owned list, one per line — an e-mail digest (or the address itself), optionally followed by
 * the masked address the panel shows. No list, no switching. The owner changes it from the panel.
 */
export function listAllowed(file) {
  try {
    return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
      const [first, ...rest] = l.split(/\s+/)
      return /^[0-9a-f]{64}$/.test(first) ? { id: first, email: rest[0] ?? null } : { id: emailDigest(first), email: maskEmail(first) }
    })
  } catch {
    return []
  }
}
export const readAllowed = (file) => new Set(listAllowed(file).map((a) => a.id))
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/

export function createClaudeAccount({
  bin, profile, home, allowedFile, restart, healthy, onSignedIn = () => {},
  loginTimeoutMs = 10 * 60_000, urlTimeoutMs = 30_000, now = () => Date.now(), log = () => {}, rename = renameSync,
}) {
  const staging = `${profile}.pending`
  const previous = `${profile}.previous`
  let pending = null
  let busy = false

  const env = (dir) => {
    const e = { HOME: home, CLAUDE_CONFIG_DIR: dir, BROWSER: '/bin/false' }
    for (const k of ['PATH', 'LANG', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) if (process.env[k]) e[k] = process.env[k]
    return e
  }
  const cli = (dir, args, timeout = 30_000) => new Promise((done) => {
    // Away from any project folder, so no CLAUDE.md or project settings reach the test question.
    execFile(bin, args, { env: env(dir), cwd: tmpdir(), timeout, maxBuffer: 1 << 20 }, (error, stdout) => {
      try {
        done({ ok: !error, body: JSON.parse(stdout) })
      } catch {
        done({ ok: !error, body: null })
      }
    })
  })

  /** Who a profile is signed in as, without anything secret. */
  async function who(dir) {
    const { body } = await cli(dir, ['auth', 'status', '--json'])
    if (!body) return { loggedIn: null }
    return {
      loggedIn: body.loggedIn === true,
      method: body.authMethod ?? null,
      subscription: body.subscriptionType ?? null,
      expiresAt: body.loginExpiresAt ?? null,
      email: maskEmail(body.email),
      digest: body.email ? emailDigest(body.email) : null,
    }
  }
  const publicWho = ({ digest, ...rest }) => ({ ...rest, allowed: digest ? readAllowed(allowedFile).has(digest) : null })

  /** One short question to the model with that profile: the only proof that the engine can work. */
  async function answers(dir) {
    const { ok, body } = await cli(dir, ['-p', 'Ответь одним словом: готов', '--output-format', 'json', '--max-turns', '1', '--tools', ''], 90_000)
    return ok && body?.is_error === false && typeof body.result === 'string' && body.result.length > 0
  }

  function saveAllowed(list) {
    writeFileSync(`${allowedFile}.tmp`, `# Claude accounts the engine may be signed in to (digest, masked address). Changed from the panel.\n${list.map((a) => `${a.id} ${a.email ?? ''}`.trim()).join('\n')}\n`, { mode: 0o600 })
    renameSync(`${allowedFile}.tmp`, allowedFile)
  }

  const drop = () => {
    if (pending) {
      clearTimeout(pending.timer)
      pending.child?.kill()
      pending = null
    }
    rmSync(staging, { recursive: true, force: true })
  }

  async function exclusive(work) {
    if (busy) throw new AccountError('busy', 'Предыдущее действие с аккаунтом ещё выполняется.')
    busy = true
    try {
      return await work()
    } finally {
      busy = false
    }
  }

  /** Restart the bridge onto whatever is in the profile folder now, and say whether it came up able to answer. */
  async function restarted() {
    try {
      await restart()
      return await healthy()
    } catch {
      return false
    }
  }

  /** An older spare profile is signed out by the official command and kept aside: its history is never deleted. */
  async function retire() {
    if (!existsSync(previous)) return
    await cli(previous, ['auth', 'logout'])
    renameSync(previous, `${profile}.archive-${new Date(now()).toISOString().replace(/[:.]/g, '')}-${randomBytes(2).toString('hex')}`)
  }

  /** Several renames as one: when one fails, those already made are undone, so the working folder is never left empty. */
  function move(steps) {
    const done = []
    try {
      for (const [from, to] of steps) {
        rename(from, to)
        done.push([from, to])
      }
    } catch (e) {
      for (const [from, to] of done.reverse()) rename(to, from)
      throw e
    }
  }

  async function swapIn(dir) {
    await retire()
    move(existsSync(profile) ? [[profile, previous], [dir, profile]] : [[dir, profile]])
  }

  // Before a switch the working folder is marked, and the mark travels with it through every rename. Whatever stopped
  // the switch (power, a killed process, a second stop during the repair), the next start finds the folder that was
  // working and puts it back. The mark is removed once the bridge is confirmed on the result.
  const MARK = '.switching', swapped = `${profile}.swap`
  const marked = (dir) => existsSync(join(dir, MARK))
  const begin = () => { if (existsSync(profile)) writeFileSync(join(profile, MARK), '', { mode: 0o600 }) }
  const settle = () => { for (const dir of [profile, previous, swapped]) rmSync(join(dir, MARK), { force: true }) }

  function recover() {
    const original = [swapped, previous].find(marked)
    if (!existsSync(profile)) {
      const from = original ?? [swapped, previous].find((dir) => existsSync(dir))
      if (from) rename(from, profile)
    } else if (original && !marked(profile)) {
      if (original === swapped) move([[profile, previous], [swapped, profile]])
      else move([[profile, swapped], [previous, profile], [swapped, previous]])
      log('claude account: an unfinished switch was found, the previous sign-in is back in place')
    }
    if (existsSync(swapped) && !existsSync(previous)) rename(swapped, previous)
    settle()
  }
  recover()

  return {
    async status() {
      return {
        account: publicWho(await who(profile)),
        pending: pending ? { state: pending.state, ...(pending.account ? { account: publicWho(pending.account) } : {}), expiresAt: new Date(pending.expiresAt).toISOString() } : null,
        canRollback: existsSync(previous),
        switching: readAllowed(allowedFile).size > 0,
        allowed: listAllowed(allowedFile),
      }
    },

    allow: (value) => exclusive(async () => {
      const email = String(value ?? '').trim()
      if (!EMAIL.test(email)) throw new AccountError('bad-email', 'Это не похоже на адрес e-mail.', 400)
      const list = listAllowed(allowedFile)
      const id = emailDigest(email)
      if (!list.some((a) => a.id === id)) {
        if (list.length >= 10) throw new AccountError('list-full', 'В списке не больше десяти адресов.')
        saveAllowed([...list, { id, email: maskEmail(email) }])
        log('claude account: an address was added to the allowed list')
      }
      return { allowed: listAllowed(allowedFile) }
    }),

    disallow: (id) => exclusive(async () => {
      const list = listAllowed(allowedFile)
      if (!list.some((a) => a.id === id)) throw new AccountError('not-found', 'Такого адреса в списке нет.', 404)
      saveAllowed(list.filter((a) => a.id !== id))
      drop()
      log('claude account: an address was removed from the allowed list')
      return { allowed: listAllowed(allowedFile) }
    }),

    /** Step 1: Anthropic's sign-in page for a new account. */
    start: () => exclusive(async () => {
      if (!readAllowed(allowedFile).size) throw new AccountError('no-allowed-list', 'Список разрешённых аккаунтов не задан на сервере.')
      drop()
      mkdirSync(staging, { recursive: true, mode: 0o700 })
      for (const name of CARRIED) {
        if (existsSync(join(profile, name))) cpSync(join(profile, name), join(staging, name), { recursive: true })
      }
      const child = spawn(bin, ['auth', 'login', '--claudeai'], { env: env(staging), cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
      const me = { child, state: 'waiting-code', out: '', expiresAt: now() + loginTimeoutMs }
      me.exited = new Promise((done) => {
        child.on('error', () => done(1))
        child.on('exit', (code) => done(code ?? 1))
      })
      child.stdin.on('error', () => {})
      const url = await new Promise((done) => {
        const timer = setTimeout(() => done(null), urlTimeoutMs)
        const read = (chunk) => {
          me.out = (me.out + chunk).slice(-8000)
          me.onOutput?.()
          const found = URL_LINE.exec(me.out)
          if (found) { clearTimeout(timer); done(found[0]) }
        }
        child.stdout.on('data', read)
        child.stderr.on('data', read)
        me.exited.then(() => { clearTimeout(timer); done(null) })
      })
      pending = me
      if (!url) {
        drop()
        throw new AccountError('no-link', 'Claude не выдал ссылку для входа.', 502)
      }
      me.timer = setTimeout(drop, loginTimeoutMs)
      me.timer.unref?.()
      log('claude account: sign-in started')
      return { url, expiresAt: new Date(me.expiresAt).toISOString() }
    }),

    /** Step 2: the code from Anthropic's page goes to the waiting sign-in. */
    code: (value) => exclusive(async () => {
      if (pending?.state !== 'waiting-code') throw new AccountError('no-sign-in', 'Вход не начат или уже истёк.')
      const code = String(value ?? '').trim()
      if (!CODE.test(code)) throw new AccountError('bad-code', 'Это не похоже на код входа. Скопируйте его целиком.', 400)
      // The real CLI does not exit on a mistyped code: it says so and waits for another, so its answer is listened for.
      const me = pending
      me.out = ''
      const refused = new Promise((done) => {
        me.onOutput = () => { if (/invalid code/i.test(me.out)) done('mistyped') }
      })
      me.child.stdin.write(`${code}\n`)
      const exit = await Promise.race([me.exited, refused, new Promise((r) => setTimeout(r, 60_000, 'slow').unref())])
      me.onOutput = null
      if (exit === 'mistyped') throw new AccountError('mistyped', 'Claude не принял этот код. Скопируйте его целиком и введите ещё раз.', 400)
      if (exit !== 0) {
        drop()
        throw new AccountError('refused', 'Anthropic не принял код. Начните вход заново.')
      }
      const account = await who(staging)
      if (!account.loggedIn) {
        drop()
        throw new AccountError('refused', 'Вход не подтверждён. Начните заново.')
      }
      if (!account.digest || !readAllowed(allowedFile).has(account.digest)) {
        await cli(staging, ['auth', 'logout'])
        drop()
        log('claude account: sign-in refused, account not on the allowed list')
        throw new AccountError('not-allowed', `Аккаунт ${account.email ?? ''} не входит в список разрешённых. Он отключён.`, 403)
      }
      pending.state = 'verified'
      pending.account = account
      return { account: publicWho(account) }
    }),

    /** Step 3: the owner confirms; the new account is tried, then takes over. */
    activate: () => exclusive(async () => {
      if (pending?.state !== 'verified') throw new AccountError('not-verified', 'Сначала завершите вход.')
      if (!(await answers(staging))) throw new AccountError('no-answer', 'Новый аккаунт не ответил на пробный вопрос. Рабочий аккаунт не менялся.')
      clearTimeout(pending.timer)
      pending = null
      begin()
      await swapIn(staging)
      onSignedIn()
      if (await restarted()) {
        settle()
        log('claude account: switched')
        return { account: publicWho(await who(profile)) }
      }
      if (!existsSync(previous)) {
        settle()
        throw new AccountError('bridge-down', 'Аккаунт подключён, но мост не отвечает. Прежнего аккаунта нет — проверьте службы в разделе «Система».', 502)
      }
      rmSync(staging, { recursive: true, force: true })
      move([[profile, staging], [previous, profile]])
      settle()
      const back = await restarted()
      drop()
      throw new AccountError('rolled-back', back ? 'Мост не заработал с новым аккаунтом. Возвращён прежний.' : 'Прежний аккаунт возвращён, но мост не отвечает. Проверьте службы в разделе «Система».', 502)
    }),

    cancel: () => exclusive(async () => {
      drop()
      return {}
    }),

    /** Signs the working account out. JARVIS stops answering until an account is connected. */
    disconnect: () => exclusive(async () => {
      drop()
      const { ok } = await cli(profile, ['auth', 'logout'])
      if (!ok) throw new AccountError('logout-failed', 'Отключить аккаунт не удалось.', 502)
      await restarted()
      log('claude account: disconnected')
      return { account: publicWho(await who(profile)) }
    }),

    /** Back to the account that worked before the last switch. */
    rollback: () => exclusive(async () => {
      if (!existsSync(previous)) throw new AccountError('no-previous', 'Прежнего аккаунта нет.')
      drop()
      // The list is what may be connected now: an address removed from it does not come back through the old profile.
      const held = (await who(previous)).digest
      if (!held || !readAllowed(allowedFile).has(held))
        throw new AccountError('not-allowed', 'Адрес прежнего аккаунта не входит в список разрешённых. Добавьте его в список и повторите. Текущий аккаунт не менялся.')
      // Only a sign-in that still works is put back: a signed-out or expired one would leave JARVIS without a brain.
      if (!(await answers(previous))) throw new AccountError('previous-dead', 'Прежнее подключение больше не действует. Текущий аккаунт не менялся.')
      const swap = () => {
        move([[profile, swapped], [previous, profile], [swapped, previous]])
      }
      begin()
      swap()
      onSignedIn()
      if (!(await restarted())) {
        swap()
        settle()
        const back = await restarted()
        throw new AccountError('rolled-back', back ? 'Мост не заработал с прежним аккаунтом. Оставлен текущий.' : 'Оставлен текущий аккаунт, но мост не отвечает. Проверьте службы в разделе «Система».', 502)
      }
      settle()
      return { account: publicWho(await who(profile)) }
    }),

    check: () => exclusive(async () => ({ answered: await answers(profile), at: new Date(now()).toISOString() })),

    close: drop,
  }
}
