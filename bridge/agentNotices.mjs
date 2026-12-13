import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { graphNotice } from './planSpeech.mjs'
import { reportBlade } from './reportScreen.mjs'

/**
 * Results of background agent jobs, told by voice without being asked.
 *
 * JARVIS hands work to the helper agents through the agents hub (agentsHub.mjs) and goes on talking: the turn that started a
 * job ends at once. When a job of his is over for good — pictures made or stopped, and for Instagram jobs the queue's answer
 * for each — the hub lists it as pending (`?pending=announce`); this module words it, sends it to every connected page as a
 * `notice` frame, and the page says it in its next quiet moment (src/lib/notices.ts). When a page says it was spoken in full
 * (`notice_ack`), the job is marked told in the hub (`announcedAt`) and the other pages are told to drop it (`notice_done`).
 *
 * The hub is the only record: nothing is kept here that a restart could lose or double. A page that was away gets what is
 * still pending when it connects; a job is told once, whoever told it. The jobs go on in the hub whatever happens to the
 * pages or to this process.
 */

const AGENT_NAMES = { codex: 'Codex', claude: 'Claude', gpt: 'GPT', chatgpt: 'ChatGPT', dot: 'Дот' }

/** A helper's summary as it can be said aloud (owner TZ §18): no source links, no addresses with paths, no markup. */
export function speakable(value) {
  return String(value ?? '')
    .replace(/(?:\s*[·|,;]?\s*!?\[[^\]]*\]\([^)]*\)?)+\s*$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/([^/\s)]+)[^\s)]*?(?=[.,;:!?]?(?:\s|\)|$))/g, '$1')
    .replace(/\*\*|`|^#{1,6}\s*/gm, '')
}

/** A GPT text task: its spoken summary when done, else what stopped it. */
function textNotice(j) {
  const who = AGENT_NAMES[j.agent] ?? j.agent ?? 'Агент'
  const reason = clip(j.note, 200) || clip(j.items?.[0]?.error, 200)
  switch (j.status) {
    case 'done':
      return `${who} выполнил задачу. ${clip(speakable(j.summary), 300) || 'Ответ в хабе агентов.'}`.trim()
    case 'limit':
      return `${who} остановился: достигнут лимит подписки ChatGPT Plus. Повторно не запускаю.`
    case 'unauthorized':
      return `${who} остановился: вход в ChatGPT отклонён, нужна повторная авторизация.`
    case 'cancelled':
      return `Задача ${who} отменена.`
    case 'interrupted':
      return `Задача ${who} прервана перезапуском службы и повторно не запускается.`
    default:
      return `${who} не справился с задачей${reason ? `: ${reason}` : '.'}`
  }
}

/** Russian plural: 1 фотография, 2 фотографии, 5 фотографий. */

export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100
  const b = a % 10
  if (a > 10 && a < 20) return many
  if (b === 1) return one
  if (b >= 2 && b <= 4) return few
  return many
}
const photos = (n) => `${n} ${plural(n, 'фотография', 'фотографии', 'фотографий')}`
const ready = (n) => plural(n, 'готова', 'готовы', 'готовы')
const added = (n) => plural(n, 'добавлена', 'добавлены', 'добавлены')
const clip = (s, n = 160) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, n) : '')

export function codeSummary(answer) {
  const clean = (text) => text.replace(/^\s*#{1,6}\s*/gm, '').replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '').replace(/(?<!\w)([*_])([^*_]+)\1(?!\w)/g, '$2').replace(/\s+/g, ' ').trim()
  const text = String(answer ?? '').trim()
  const brief = text.match(/^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*)?Кратко(?:\*\*)?:([^\r\n]*)/mi)
  const paragraph = text.replace(/^(?:#{1,6}[ \t]+[^\r\n]+\r?\n\s*)+/, '').split(/\r?\n[ \t]*\r?\n/, 1)[0]
  const summary = clean(brief?.[1] || paragraph || text)
  if (summary.length <= 400) return summary
  const prefix = summary.slice(0, 401)
  const sentences = [...prefix.matchAll(/[.!?…](?=\s)/g)]
  const end = sentences.at(-1)?.index
  return summary.slice(0, end === undefined ? Math.max(0, prefix.lastIndexOf(' ')) : Math.min(end + 1, 400))
}

function reportTitle(id) {
  const date = id.replace(/^j-(\d{4})(\d{2})(\d{2})-.*$/, '$1-$2-$3')
  return { date, title: `Отчёт Codex ${date} (${id})` }
}

export function writeCodeReport(dir, job) {
  if (!/^j-\d{8}-[0-9a-f]{6}$/.test(job.id) || typeof job.answer !== 'string') return null
  const { date, title } = reportTitle(job.id)
  const name = `otchet-codex-${date}-${job.id}.md`
  const file = join(dir, name)
  try {
    if (lstatSync(file).isFile()) return { name }
    throw new Error('Report path is not a regular file')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  mkdirSync(dir, { recursive: true })
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `# ${title}\n\n${job.task ?? job.theme ?? ''}\n\n${job.answer}`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  return { name }
}

/** The detailed result of a finished plan for the owner's documents panel (the existing docs folder, like code reports). */
export function writeGraphReport(dir, graphId, result) {
  if (!/^g-[a-f0-9-]{8,60}$/.test(graphId) || !Array.isArray(result?.nodes)) return null
  const name = `otchet-plan-${graphId.slice(2)}.md`
  const file = join(dir, name)
  try {
    if (lstatSync(file).isFile()) return { name }
    throw new Error('Report path is not a regular file')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const states = { done: 'выполнен', failed: 'не выполнен', skipped: 'пропущен', cancelled: 'отменён', pending: 'не начат', running: 'не завершён' }
  const verdicts = { pass: 'проверка пройдена', fail: 'проверка не пройдена', unclear: 'проверка неясна' }
  const body = result.nodes.map((n, i) => [
    `## Шаг ${i + 1}. ${String(n.goal ?? '').replace(/\s+/g, ' ').trim()}`,
    `Состояние: ${states[n.state] ?? n.state}${n.reason ? ` (${n.reason})` : ''}${n.verdict ? `; ${verdicts[n.verdict.verdict] ?? n.verdict.verdict}: ${String(n.verdict.reason ?? '').trim()}` : ''}`,
    '', n.result ? String(n.result) : '_Результата нет._', '',
  ].join('\n')).join('\n')
  mkdirSync(dir, { recursive: true })
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `# Результат плана\n\n${body}${result.truncated ? '\n_Часть текста сокращена._\n' : ''}`, { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  return { name }
}

/** What he says when a job is over: what was asked, what came out, where it is — and the reason when it failed. */
export function noticeText(j, report = null) {
  if (j.workflow) {
    if (j.confirmation) {
      const { to, subject, effect, app } = j.confirmation
      if (!to) {
        const action = { create: 'создание', edit: 'изменение', delete: 'удаление', send: 'отправку' }[effect] ?? 'действие'
        return `Подготовлено действие в сервисе ${clip(app, 70) || 'подключённого приложения'}: ${action}. Попросите прочитать действие перед подтверждением.`
      }
      return `Письмо для ${to}, тема «${subject}». Отправить? Можно попросить прочитать письмо перед отправкой.`
    }
    if (j.status === 'done') return clip(speakable(j.summary), 300) || 'Поручение выполнено.'
    return clip(j.note, 300) || 'Поручение не выполнено.'
  }
  if (j.research) {
    if (j.status === 'done') return 'Исследование завершено. ' + (clip(speakable(j.summary), 300) || 'Отчёт доступен в хабе.')
    if (j.status === 'cancelled') return 'Исследование отменено.'
    return 'Исследование завершилось с ошибкой. Подробности доступны в хабе.'
  }
  if (j.type === 'code') {
    const who = AGENT_NAMES[j.doneBy] ?? AGENT_NAMES[j.agent] ?? AGENT_NAMES.codex
    if (j.status === 'done') {
      const summary = codeSummary(j.answer)
      const spoken = summary ? ` ${summary}${/[.!?…]$/.test(summary) ? '' : '.'}` : ''
      const where = report?.name
        ? 'Полный отчёт сохранён в документах. Скажите «покажи отчёт Codex», чтобы открыть его на экране.'
        : `Полный отчёт доступен в хабе по номеру задачи${j.id ? ` ${j.id}` : ''}.`
      return `${who} завершил проверку.${spoken} ${where}`
    }
    if (j.status === 'cancelled') return `Проверка ${who} отменена.`
    const reason = clip(j.note, 200) || clip(j.error, 200) || clip(j.items?.find((i) => i.error)?.error, 200)
    return `Проверка ${who} не выполнена${reason ? `: ${reason}` : '.'}`
  }
  if (j.type === 'text') return textNotice(j)
  const who = AGENT_NAMES[j.agent] ?? j.agent ?? 'Агент'
  const items = Array.isArray(j.items) ? j.items : []
  const done = items.filter((i) => i.status === 'done').length
  const total = j.count ?? items.length
  const q = j.queue
  const reason = clip(j.note) || clip(items.find((i) => i.error)?.error) || ''
  /** Where the made pictures are: the Instagram queue (with what it did not take), or the hub. */
  const where = () => {
    if (!done) return ''
    if (!q) return ` ${done === 1 ? 'Она лежит' : 'Они лежат'} в хабе агентов.`
    const parts = []
    if (q.added) parts.push(`в очередь Instagram ${added(q.added)} ${q.added}`)
    if (q.duplicate) parts.push(`${q.duplicate} уже ${q.duplicate === 1 ? 'была' : 'были'} в очереди`)
    if (q.failed) parts.push(`${q.failed} очередь не приняла`)
    return parts.length ? ` ${parts.join(', ')}.`.replace(/^ в/, ' В') : ''
  }
  const brand = j.reference ? ' по вашему референсу' : ''
  const made = done === 1 ? `Фотография${brand} готова` : `${photos(done)}${brand} ${ready(done)}`
  switch (j.status) {
    case 'done':
      // the usual end: all made, all in the queue
      if (q && q.added === done && !q.duplicate && !q.failed) return `${who} завершил работу. ${made} и ${done === 1 ? 'добавлена' : 'добавлены'} в очередь Instagram.`
      return `${who} завершил работу. ${made}.${where()}`
    case 'partial':
      return `${who} завершил работу частично: готово ${done} из ${total}.${where()}${reason ? ` Причина: ${reason}` : ''}`.trim()
    case 'limit':
      return `${who} остановился: достигнут лимит подписки ChatGPT Plus. Готово ${done} из ${total}.${where()} Повторно не запускаю.`.replace(/\s+/g, ' ').trim()
    case 'unauthorized':
      return `${who} остановился: вход в ChatGPT отклонён, нужна повторная авторизация. Готово ${done} из ${total}.${where()}`.trim()
    case 'cancelled':
      return `Задание ${who} отменено. Готово ${done} из ${total}.${where()}`.trim()
    case 'interrupted':
      return `Задание ${who} прервано перезапуском службы. Готово ${done} из ${total}.${where()} Повторно оно не запускается.`.trim()
    default:
      return `${who} не справился с заданием${reason ? `: ${reason}` : '.'}${done ? ` Готово ${done} из ${total}.${where()}` : ''}`.trim()
  }
}

/**
 * @param {{ hub: { call: Function }, intervalMs?: number, log?: (line: string) => void,
 *   logError?: (line: string) => void, onFinished?: (job: object) => void,
 *   saveReport?: (job: object) => ({ name: string } | null) }} o
 */
export function createAgentNotices({ hub, intervalMs = 4000, log = () => {}, onFinished = null, saveReport = null, saveGraphReport = null, logError = console.error }) {
  /** jobs already handed to onFinished */
  const finishedSeen = new Set()
  /** connected page sockets → the notice ids already sent on each */
  const sockets = new Map()
  /** id → text of what is pending now, as the hub last said */
  let pending = new Map()
  /** id → the report panel that goes to the owner's screen with that notice */
  let screens = new Map()
  const reportFailures = new Map()
  const reviews = new Map()
  const confirmationNotices = new Set()
  /** notices about the owner's actions (recipients, subjects, results): for his connections only */
  const privateIds = new Set()
  const owners = new Set()
  const shown = (id) => id.replace(/-a[^-]*$/, '-a…')
  /** ids a page has spoken but the hub has not yet taken as told (a failed call): asked again on the next look */
  const toTell = new Set()
  let timer = null
  let looking = false

  const sendTo = (socket, frame) => {
    try {
      if (socket.readyState === 1) socket.send(JSON.stringify(frame))
    } catch {}
  }
  const flush = (socket) => {
    const sent = sockets.get(socket)
    if (!sent) return
    for (const [id, text] of pending) {
      if (sent.has(id) || toTell.has(id) || (privateIds.has(id) && !owners.has(socket))) continue
      sent.add(id)
      // The finished report first, straight from the hub: it needs no turn, so nothing said or heard can cancel it.
      if (screens.has(id) && owners.has(socket)) sendTo(socket, { type: 'blade', blade: screens.get(id) })
      sendTo(socket, { type: 'notice', id, text })
    }
  }

  async function tell(id) {
    const r = await hub.call('POST', id.startsWith('g-') ? `/api/graphs/${id}/announced` : `/api/jobs/${id}/announced`, {})
    if (r.ok || r.status === 409 || r.status === 404) {
      toTell.delete(id)
      pending.delete(id)
      for (const s of sockets.keys()) sendTo(s, { type: 'notice_done', id })
      log(`[agents] notice ${shown(id)}: told${r.ok ? '' : ` (${r.status})`}`)
      return true
    }
    toTell.add(id)
    return false
  }

  async function look() {
    if (looking) return
    looking = true
    try {
      for (const id of [...toTell]) await tell(id)
      const r = await hub.call('GET', '/api/jobs?pending=announce&limit=50')
      if (!r.ok || !Array.isArray(r.body?.jobs)) return
      const next = new Map()
      const nextScreens = new Map()
      confirmationNotices.clear()
      const mine = new Set()
      for (const j of r.body.jobs) {
        if (!/^j-\d{8}-[0-9a-f]{6}$/.test(j.id)) continue
        const id = j.id + (j.confirmation ? `-a${j.confirmation.code}` : j.workflowWait ? `-w${j.workflowStep}` : '')
        // a research summary is the owner's too, like the report itself (owner 13.12: nothing confidential to others)
        if (j.workflow || j.confirmation || j.workflowWait || j.research) mine.add(id)
        if (j.type === 'code' && pending.has(id)) {
          next.set(id, pending.get(id))
        } else if (j.type === 'code' && j.status === 'done' && !toTell.has(id)) {
          let full = j
          let report = null
          try {
            const result = await hub.call('GET', `/api/jobs/${j.id}`)
            if (!result.ok || !result.body) throw new Error(`hub detail status ${result.status}`)
            full = { ...j, ...result.body, answer: result.body.answer }
            report = await saveReport?.(full)
            if (saveReport && !report?.name) throw new Error('Empty or invalid report')
          } catch (error) {
            logError(`[agents] report ${j.id}: ${error?.message ?? error}`)
            const failures = (reportFailures.get(id) ?? 0) + 1
            if (failures < 3) {
              reportFailures.set(id, failures)
              continue
            }
          }
          reportFailures.delete(id)
          next.set(id, noticeText(full, report))
        } else {
          if (j.research && j.status === 'done' && !toTell.has(id)) {
            let blade = screens.get(id) ?? reportBlade(j)
            if (!blade) {
              try {
                const detail = await hub.call('GET', `/api/jobs/${j.id}`)
                if (!detail.ok || !detail.body) throw new Error(`hub detail status ${detail.status}`)
                blade = reportBlade({ ...j, ...detail.body })
              } catch (error) {
                logError(`[agents] report ${j.id}: ${error?.message ?? error}`)
                const failures = (reportFailures.get(id) ?? 0) + 1
                // the notice waits for the report, but not for ever
                if (failures < 3) { reportFailures.set(id, failures); continue }
              }
              reportFailures.delete(id)
            }
            if (blade) {
              if (!screens.has(id)) log(`[agents] report ${j.id}: ready for the screen chars=${blade.html.length}`)
              nextScreens.set(id, blade)
            }
          }
          next.set(id, noticeText(j))
        }
        if (onFinished && j.status === 'done' && j.type === 'text' && !finishedSeen.has(j.id)) {
          // The list may omit the proposals or the answer (which can carry an experience block).
          const result = j.proposals?.length && (!j.memoryRefs?.length || typeof j.answer === 'string')
            ? { ok: true, body: j } : await hub.call('GET', `/api/jobs/${j.id}`)
          if (result.ok && result.body) {
            const full = { ...j, ...result.body }
            finishedSeen.add(j.id)
            if (full.memoryRefs?.length || full.proposals?.length ||
                (typeof full.answer === 'string' && full.answer.includes('```experience'))) onFinished(full)
          }
        }
        if (j.confirmation?.to) confirmationNotices.add(id)
      }
      // Finished plans/graphs (5.8) are told the same way: one short sentence, details in the panel; a graph is told once.
      const g = await hub.call('GET', '/api/graphs?pending=announce')
      if (g.ok && Array.isArray(g.body?.graphs)) {
        for (const graph of g.body.graphs) {
          if (!/^g-[a-f0-9-]{8,60}$/.test(graph.id) || toTell.has(graph.id)) continue
          if (!pending.has(graph.id) && saveGraphReport) {
            // the detailed result goes to the documents panel first; the sentence says so only when it is there
            let saved = null
            try {
              const detail = await hub.call('GET', `/api/graphs/${graph.id}/result`)
              saved = detail.ok ? await saveGraphReport(graph.id, detail.body) : null
            } catch (error) { logError(`[agents] plan report ${graph.id}: ${error?.message ?? error}`) }
            if (!saved?.name) {
              const failures = (reportFailures.get(graph.id) ?? 0) + 1
              if (failures < 3) { reportFailures.set(graph.id, failures); continue }
            }
            reportFailures.delete(graph.id)
            next.set(graph.id, graphNotice(graph, Boolean(saved?.name)))
            continue
          }
          next.set(graph.id, pending.get(graph.id) ?? graphNotice(graph))
        }
      }
      for (const id of next.keys()) if (!pending.has(id)) log(`[agents] notice ${shown(id)}: pending`)
      for (const id of pending.keys()) if (!next.has(id)) {
        for (const socket of sockets.keys()) sendTo(socket, { type: 'notice_done', id })
      }
      pending = next
      screens = nextScreens
      for (const id of mine) privateIds.add(id)
      for (const id of privateIds) if (!next.has(id)) privateIds.delete(id)
      for (const s of sockets.keys()) flush(s)
    } catch (e) {
      log(`[agents] notices: ${e?.message ?? e}`)
    } finally {
      looking = false
    }
  }

  return {
    /** A page connected: it gets what is pending now (again, after a reconnect). */
    attach(socket, { owner = false } = {}) {
      sockets.set(socket, new Set())
      if (owner) owners.add(socket)
      flush(socket)
    },
    detach(socket) {
      sockets.delete(socket)
      owners.delete(socket)
      reviews.delete(socket)
    },
    present(socket, text, offer) {
      if (!sockets.has(socket) || socket.readyState !== 1) return
      const previous = reviews.get(socket)
      // Removing a superseded review from the existing client queue prevents an obsolete playback ack.
      if (previous) sendTo(socket, { type: 'notice_done', id: previous.id })
      const id = `voice-${randomBytes(12).toString('hex')}`
      reviews.set(socket, { id, offer })
      sendTo(socket, { type: 'notice', id, text })
      return id
    },
    async ack(id, socket) {
      // «Told» is told for everyone, so only the owner's own page may say it.
      if (socket && !owners.has(socket)) return null
      const review = reviews.get(socket)
      if (review?.id === id) {
        reviews.delete(socket)
        sendTo(socket, { type: 'notice_done', id })
        return review.offer
      }
      if (typeof id !== 'string' || !pending.has(id) || (socket && !sockets.get(socket)?.has(id))) return null
      const confirmation = socket && confirmationNotices.has(id)
      const acknowledged = await tell(id)
      if (!acknowledged || !confirmation) return acknowledged
      const response = await hub.call('POST', '/api/workflows/voice-offer', {})
      return response?.ok && response.body.noticeId === id ? { ...response.body, reviewed: true } : null
    },
    look,
    pending: () => [...pending.keys()],
    start() {
      if (timer) return
      timer = setInterval(() => void look(), intervalMs)
      timer.unref?.()
      void look()
    },
    stop() {
      clearInterval(timer)
      timer = null
    },
  }
}
