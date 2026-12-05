/**
 * «Сколько у меня на балансе»: one tool, reading only, over a list of balance SOURCES.
 *
 * A source is `{ id, label, read }`, `read()` being a real request to the account's own authorised API that returns
 * `{ amount, currency, at }` or throws. Nothing is stored here: no amount in the code, the prompt or a file, and an
 * old reading is never offered as the current one. With no source connected the tool says exactly that — it does not
 * invent a sum and does not answer «from capabilities». A source is added by one line in `balanceSources()` of
 * server.mjs, when its access exists.
 */

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] })
const TIMEOUT_MS = 10_000

const withTimeout = (p) =>
  Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), TIMEOUT_MS).unref?.())])

/**
 * Reads every source (or the one asked for) now. Each result is its own: a reading, or the reason there is none.
 * The total is given only when every read succeeded and all are in one currency.
 * @param {Array<{ id: string, label: string, read: () => Promise<{ amount: number, currency: string }> }>} sources
 * @param {{ account?: string, now?: () => Date }} [o]
 */
export async function readBalances(sources, { account, now = () => new Date() } = {}) {
  if (!sources.length) {
    return {
      ok: false,
      reason: 'no_source',
      message: 'Ни один источник баланса не подключён: у JARVIS нет авторизованного доступа к счёту. Суммы нет — не называйте её. Нужно подключить доступ к конкретному счёту (API-ключ или вход владельца).',
    }
  }
  const asked = account ? account.trim().toLowerCase() : null
  const chosen = asked ? sources.filter((s) => s.id.toLowerCase() === asked || s.label.toLowerCase().includes(asked)) : sources
  if (!chosen.length) {
    return { ok: false, reason: 'unknown_account', message: `Такого счёта нет среди подключённых: ${sources.map((s) => s.label).join(', ')}. Суммы нет — не называйте её.` }
  }
  const accounts = []
  for (const s of chosen) {
    try {
      const r = await withTimeout(s.read())
      if (!r || !Number.isFinite(r.amount) || typeof r.currency !== 'string' || !r.currency) throw new Error('bad_answer')
      accounts.push({ id: s.id, label: s.label, ok: true, amount: r.amount, currency: r.currency, at: now().toISOString() })
    } catch (err) {
      accounts.push({ id: s.id, label: s.label, ok: false, reason: err instanceof Error && err.message === 'timeout' ? 'источник не ответил вовремя' : 'источник недоступен или ответил непонятно' })
    }
  }
  const good = accounts.filter((a) => a.ok)
  const currencies = new Set(good.map((a) => a.currency))
  const total = good.length > 1 && good.length === accounts.length && currencies.size === 1 ? { amount: good.reduce((t, a) => t + a.amount, 0), currency: [...currencies][0] } : null
  return { ok: good.length > 0, accounts, total }
}

const RULES =
  'Account balance. When asked about a balance («сколько на балансе», «сколько денег осталось»), ALWAYS call balance_read first and answer from its result of this turn: say the amount, the currency and when it was read. ' +
  'Several accounts → each one apart; a total only if the result has one. If the tool says there is no source or a read failed, say that reason plainly and give NO amount — never a remembered, estimated or earlier figure. ' +
  'Never explain «what you can do» instead of calling the tool.'

/** @param {Array<{ id: string, label: string, read: () => Promise<any> }>} sources */
export function balanceServer(sources) {
  return createSdkMcpServer({
    name: 'jarvis_balance',
    version: '1.0.0',
    instructions: RULES,
    alwaysLoad: true,
    tools: [
      tool(
        'balance_read',
        'Reads the current balance of the connected account(s) right now, from the account itself. Optional account: the name or id of one of them. With no source connected it says so and returns no amount.',
        { account: z.string().max(60).optional() },
        async ({ account }) => {
          const r = await readBalances(sources, { account })
          if (r.reason === 'no_source' || r.reason === 'unknown_account') return fail(r.message)
          const lines = r.accounts.map((a) => (a.ok ? `${a.label}: ${a.amount} ${a.currency}, получено ${a.at}` : `${a.label}: баланс получить не удалось — ${a.reason}`))
          if (r.total) lines.push(`Итого: ${r.total.amount} ${r.total.currency}`)
          return { isError: !r.ok, content: [{ type: 'text', text: lines.join('\n') }] }
        },
      ),
    ],
  })
}
