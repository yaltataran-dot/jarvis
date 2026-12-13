import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { codeSummary, createAgentNotices, noticeText, plural, writeCodeReport, writeGraphReport } from '../bridge/agentNotices.mjs'

/** The agents' results told by voice: worded right, sent to every page, told once, kept by the hub across everything. */

const job = (o = {}) => ({ id: 'j-20261201-aaaaaa', agent: 'codex', type: 'images', count: 10, status: 'done', note: null, reference: null, queue: { added: 10, duplicate: 0, failed: 0, pending: 0 }, items: Array.from({ length: o.made ?? 10 }, (_, i) => ({ n: i + 1, status: 'done' })), ...o })

test('the words: the usual end, a hub-only job, a partial one, a limit, a failure, one picture, by the reference', () => {
  assert.equal(plural(1, 'а', 'б', 'в'), 'а')
  assert.equal(plural(3, 'а', 'б', 'в'), 'б')
  assert.equal(plural(11, 'а', 'б', 'в'), 'в')
  assert.equal(plural(22, 'а', 'б', 'в'), 'б')
  assert.equal(noticeText(job()), 'Codex завершил работу. 10 фотографий готовы и добавлены в очередь Instagram.')
  assert.equal(noticeText(job({ count: 1, made: 1, queue: { added: 1, duplicate: 0, failed: 0, pending: 0 } })), 'Codex завершил работу. Фотография готова и добавлена в очередь Instagram.')
  assert.equal(noticeText(job({ reference: { sha256: 'x' } })), 'Codex завершил работу. 10 фотографий по вашему референсу готовы и добавлены в очередь Instagram.')
  assert.equal(noticeText(job({ count: 3, made: 3, queue: null })), 'Codex завершил работу. 3 фотографии готовы. Они лежат в хабе агентов.')
  assert.equal(noticeText(job({ count: 3, made: 3, queue: { added: 2, duplicate: 1, failed: 0, pending: 0 } })), 'Codex завершил работу. 3 фотографии готовы. В очередь Instagram добавлены 2, 1 уже была в очереди.')
  assert.match(noticeText(job({ status: 'limit', made: 3, note: 'Достигнут лимит подписки ChatGPT Plus.', queue: { added: 3, duplicate: 0, failed: 0, pending: 0 } })), /^Codex остановился: достигнут лимит подписки ChatGPT Plus\. Готово 3 из 10\. В очередь Instagram добавлены 3\. Повторно не запускаю\.$/)
  assert.match(noticeText(job({ status: 'failed', made: 0, note: '2 сбоя подряд: Codex завершился с кодом 1.', queue: { added: 0, duplicate: 0, failed: 0, pending: 0 } })), /^Codex не справился с заданием: 2 сбоя подряд/)
  assert.match(noticeText(job({ status: 'partial', made: 8, note: null, items: [...Array.from({ length: 8 }, () => ({ status: 'done' })), { status: 'failed', error: 'Codex не ответил за 300 с' }, { status: 'failed' }], queue: { added: 8, duplicate: 0, failed: 0, pending: 0 } })), /^Codex завершил работу частично: готово 8 из 10\. В очередь Instagram добавлены 8\. Причина: Codex не ответил/)
  assert.match(noticeText(job({ status: 'unauthorized', made: 0, queue: null })), /нужна повторная авторизация/)
  assert.match(noticeText(job({ status: 'interrupted', made: 2, queue: null })), /прервано перезапуском службы\. Готово 2 из 10/)
})

function fakeHub(jobs) {
  const calls = []
  let failTell = false
  return {
    calls,
    jobs,
    setFailTell: (v) => (failTell = v),
    call: async (method, path) => {
      calls.push([method, path])
      if (method === 'GET' && path.startsWith('/api/jobs?pending=announce')) return { ok: true, status: 200, body: { jobs: jobs.filter((j) => !j.announcedAt) } }
      const m = /^\/api\/jobs\/(.+)\/announced$/.exec(path)
      if (method === 'POST' && m) {
        if (failTell) return { ok: false, status: 0, error: 'unavailable' }
        const j = jobs.find((x) => x.id === m[1])
        if (!j) return { ok: false, status: 404 }
        if (j.announcedAt) return { ok: false, status: 409 }
        j.announcedAt = 'now'
        return { ok: true, status: 200, body: { ok: true } }
      }
      return { ok: false, status: 404 }
    },
  }
}
const sock = () => {
  const got = []
  return { readyState: 1, got, send: (s) => got.push(JSON.parse(s)) }
}

test('completed text proposals without memory refs are discovered in job details and handed off once', async () => {
  const summary = job({ type: 'text', agent: 'dot' })
  const experience = job({ id: 'j-20261201-bbbbbb', type: 'text', agent: 'gpt' })
  const full = { ...summary, proposals: [{ type: 'fact', project: 'tech', text: 'Example finding' }] }
  const withAnswer = { ...experience, answer: '```experience\n{"proposals":[{"type":"fact","text":"Example finding"}]}\n```' }
  const seen = []
  let detailCalls = 0
  const notices = createAgentNotices({
    hub: { call: async (_method, path) => {
      if (path.includes('?')) return { ok: true, body: { jobs: [summary, experience] } }
      if (++detailCalls === 1) return { ok: false, status: 503 }
      return { ok: true, body: path.endsWith(summary.id) ? full : withAnswer }
    } },
    onFinished: (j) => seen.push(j),
  })
  await notices.look()
  await notices.look()
  await notices.look()
  assert.deepEqual(seen, [withAnswer, full])
  assert.equal(detailCalls, 3)
})

test('every page gets what is pending, once per connection; a reconnect gets it again; nothing when nothing is over', async () => {
  const hub = fakeHub([])
  const n = createAgentNotices({ hub })
  const a = sock()
  n.attach(a, { owner: true })
  await n.look()
  assert.deepEqual(a.got, [], 'nothing pending: nothing sent')
  hub.jobs.push(job())
  await n.look()
  await n.look()
  assert.deepEqual(a.got.map((f) => [f.type, f.id]), [['notice', 'j-20261201-aaaaaa']], 'once on this page however many looks')
  const b = sock()
  n.attach(b, { owner: true })
  assert.deepEqual(b.got.map((f) => f.type), ['notice'], 'a page that connects gets it at once')
  n.detach(a)
  const a2 = sock()
  n.attach(a2, { owner: true })
  assert.deepEqual(a2.got.map((f) => f.type), ['notice'], 'the same page back after a reconnect: again (it was not said)')
})

test('said in full on one page: told in the hub once, dropped on the others, never sent again — across a bridge restart too', async () => {
  const hub = fakeHub([job()])
  const n = createAgentNotices({ hub })
  const a = sock()
  const b = sock()
  n.attach(a, { owner: true })
  n.attach(b, { owner: true })
  await n.look()
  assert.equal(await n.ack('j-20261201-aaaaaa'), true)
  assert.equal(hub.jobs[0].announcedAt, 'now')
  assert.deepEqual(b.got.map((f) => f.type), ['notice', 'notice_done'])
  assert.equal(await n.ack('j-20261201-aaaaaa'), null, 'a second ack is nothing')
  await n.look()
  const c = sock()
  n.attach(c, { owner: true })
  assert.deepEqual(c.got, [], 'a page that connects later hears nothing of it')
  const restarted = createAgentNotices({ hub })
  const d = sock()
  restarted.attach(d, { owner: true })
  await restarted.look()
  assert.deepEqual(d.got, [], 'the hub keeps it told: a restarted bridge does not tell it again')
  assert.equal(hub.calls.filter(([m, p]) => m === 'POST' && p.endsWith('/announced')).length, 1)
})

test('not yet told when nobody listens: kept by the hub, told to the first page that comes; an unknown id is ignored', async () => {
  const hub = fakeHub([job({ id: 'j-20261201-bbbbbb' })])
  const n = createAgentNotices({ hub })
  await n.look()
  assert.deepEqual(n.pending(), ['j-20261201-bbbbbb'])
  assert.equal(await n.ack('j-20261201-zzzzzz'), null)
  const a = sock()
  n.attach(a, { owner: true })
  assert.equal(a.got[0].text, 'Codex завершил работу. 10 фотографий готовы и добавлены в очередь Instagram.')
})

test('the hub away when a page said it: asked again on the next look, the page is not sent it again meanwhile', async () => {
  const hub = fakeHub([job()])
  const n = createAgentNotices({ hub })
  const a = sock()
  n.attach(a, { owner: true })
  await n.look()
  hub.setFailTell(true)
  assert.equal(await n.ack('j-20261201-aaaaaa'), false)
  const b = sock()
  n.attach(b, { owner: true })
  assert.deepEqual(b.got, [], 'said already: not offered to another page while the hub is away')
  hub.setFailTell(false)
  await n.look()
  assert.equal(hub.jobs[0].announcedAt, 'now')
  assert.ok(a.got.some((f) => f.type === 'notice_done'))
})

test('code review notices name Codex and report the result or reason', () => {
  const code = { type: 'code', by: 'jarvis' }
  assert.equal(noticeText({ ...code, doneBy: 'codex', status: 'done', answer: 'Найдена одна ошибка.\nПодробности в отчёте.' }), 'Codex завершил проверку. Найдена одна ошибка. Подробности в отчёте. Полный отчёт доступен в хабе по номеру задачи.')
  assert.equal(noticeText({ ...code, agent: 'codex', status: 'done', answer: 'а'.repeat(650) }), 'Codex завершил проверку. Полный отчёт доступен в хабе по номеру задачи.')
  assert.equal(noticeText({ ...code, agent: 'codex', status: 'failed', note: 'Помощник недоступен.' }), 'Проверка Codex не выполнена: Помощник недоступен.')
  assert.equal(noticeText({ ...code, status: 'failed', error: 'Ошибка хаба.' }), 'Проверка Codex не выполнена: Ошибка хаба.')
  assert.equal(noticeText({ ...code, status: 'cancelled' }), 'Проверка Codex отменена.')
})

test('the pending list can omit the code report and the bridge reads it by job id', async () => {
  const id = 'j-20261207-abcdef'
  const code = { id, type: 'code', by: 'jarvis', status: 'done' }
  const hub = {
    call: async (method, path) => {
      assert.equal(method, 'GET')
      if (path === '/api/jobs?pending=announce&limit=50') return { ok: true, body: { jobs: [code] } }
      if (path === '/api/graphs?pending=announce') return { ok: true, body: { graphs: [] } } // 5.8: graphs are polled too (this test still only checks jobs)
      assert.equal(path, `/api/jobs/${id}`)
      return { ok: true, body: { ...code, doneBy: 'codex', answer: 'Проверка прошла успешно.' } }
    },
  }
  const notices = createAgentNotices({ hub })
  const socket = sock()
  notices.attach(socket, { owner: true })
  await notices.look()
  assert.deepEqual(socket.got, [{ type: 'notice', id, text: `Codex завершил проверку. Проверка прошла успешно. Полный отчёт доступен в хабе по номеру задачи ${id}.` }])
})

test('the full Codex report is saved byte for byte while the notice reads the short summary', async () => {
  const dir = mkdtempSync('jarvis-reports-')
  try {
    const id = 'j-20261207-abcdef'
    const answer = '# Проверка\r\n\r\n## **Кратко:** Исправьте [проверку](bridge/server.mjs).\r\n\r\n' +
      '  Детали и примеры.\r\n'.repeat(240) + '\nКОНЕЦ ОТЧЁТА  \n'
    assert.ok(answer.length > 3000)
    const full = { id, type: 'code', status: 'done', task: 'Проверить мост', answer }
    const notices = createAgentNotices({
      hub: { call: async (_method, path) => ({ ok: true, body: path.includes('?') ?
        { jobs: [{ ...full, answer: 'Обрезанный ответ' }] } : full }) },
      saveReport: (job) => writeCodeReport(dir, job),
    })
    const socket = sock()
    notices.attach(socket, { owner: true })
    await notices.look()
    const name = `otchet-codex-2026-12-07-${id}.md`
    const title = `Отчёт Codex 2026-12-07 (${id})`
    const path = join(dir, name)
    const bytes = Buffer.from(`# ${title}\n\n${full.task}\n\n${answer}`)
    assert.deepEqual(readFileSync(path), bytes)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.deepEqual(writeCodeReport(dir, { ...full, answer: 'Повтор' }), { name })
    assert.deepEqual(readdirSync(dir), [name])
    assert.deepEqual(readFileSync(path), bytes)
    assert.equal(socket.got[0].text, `Codex завершил проверку. Исправьте проверку. Полный отчёт сохранён в документах. Скажите «покажи отчёт Codex», чтобы открыть его на экране.`)
    assert.doesNotMatch(socket.got[0].text, /КОНЕЦ ОТЧЁТА|bridge\/server/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex summary strips Markdown and ends at a sentence or word boundary', () => {
  assert.equal(codeSummary('# Проверка\n\n**Нашли** [ошибку](code.mjs).\n\nДетали.'), 'Нашли ошибку.')
  assert.equal(codeSummary('Первое предложение. ' + 'длинное '.repeat(60)), 'Первое предложение.')
  const words = codeSummary('длинное '.repeat(60))
  assert.ok(words.length <= 400 && words.endsWith('длинное'))
})

test('three report save failures are logged and the notice points to the hub job', async () => {
  const full = { id: 'j-20261207-abcdef', type: 'code', status: 'done', answer: 'Кратко: Найдена ошибка.' }
  const errors = []
  let attempts = 0
  const notices = createAgentNotices({
    hub: { call: async (_method, path) => ({ ok: true, body: path.includes('?') ? { jobs: [full] } : full }) },
    saveReport: () => {
      attempts++
      throw new Error('ENOSPC')
    },
    logError: (message) => errors.push(message),
  })
  const socket = sock()
  notices.attach(socket, { owner: true })
  await notices.look()
  await notices.look()
  assert.deepEqual(socket.got, [])
  assert.deepEqual(notices.pending(), [])
  await notices.look()
  assert.deepEqual(socket.got, [{ type: 'notice', id: full.id, text: `Codex завершил проверку. Найдена ошибка. Полный отчёт доступен в хабе по номеру задачи ${full.id}.` }])
  await notices.look()
  assert.equal(attempts, 3)
  assert.equal(errors.length, 3)
  for (const message of errors) assert.match(message, /ENOSPC/)
})

test('a code notice links to the saved document after a detail failure and a save failure', async () => {
  const dir = mkdtempSync('jarvis-reports-')
  try {
    const full = { id: 'j-20261207-abcdef', type: 'code', status: 'done', answer: 'Кратко: Найдена ошибка.' }
    let detailCalls = 0
    let saveCalls = 0
    const notices = createAgentNotices({
      hub: { call: async (_method, path) => {
        if (path.includes('?')) return { ok: true, body: { jobs: [full] } }
        if (++detailCalls === 1) return { ok: false, status: 503 }
        return { ok: true, body: full }
      } },
      saveReport: (job) => {
        if (++saveCalls === 1) throw new Error('ENOSPC')
        return writeCodeReport(dir, job)
      },
      logError: () => {},
    })
    const socket = sock()
    notices.attach(socket, { owner: true })
    for (let i = 0; i < 2; i++) {
      await notices.look()
      assert.deepEqual(socket.got, [])
      assert.deepEqual(notices.pending(), [])
      assert.deepEqual(readdirSync(dir), [])
    }
    await notices.look()
    const name = `otchet-codex-2026-12-07-${full.id}.md`
    assert.deepEqual(readdirSync(dir), [name])
    assert.ok(readFileSync(join(dir, name), 'utf8').endsWith(full.answer))
    assert.deepEqual(socket.got, [{ type: 'notice', id: full.id, text: 'Codex завершил проверку. Найдена ошибка. Полный отчёт сохранён в документах. Скажите «покажи отчёт Codex», чтобы открыть его на экране.' }])
    await notices.look()
    assert.equal(detailCalls, 3)
    assert.equal(saveCalls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a finished research or text task is said without source links or markup', async () => {
  const { noticeText } = await import('../bridge/agentNotices.mjs')
  const summary = 'Active LTS — **Node.js v26**. [Релиз](https://nodejs.org/en/blog/release/v26) · [Расписание](https://github.com/nodejs/Release/blob/main/sched'
  assert.equal(noticeText({ research: true, status: 'done', summary }), 'Исследование завершено. Active LTS — Node.js v26.')
  assert.equal(noticeText({ type: 'text', agent: 'gpt', status: 'done', summary: 'Сайт: https://www.python.org/downloads/. Это [официальный](https://x.invalid/a) адрес.' }),
    'GPT выполнил задачу. Сайт: www.python.org. Это официальный адрес.')
})

test('a finished graph is told once in one short sentence without internal names, and marked told in the hub', async () => {
  const graph = { id: 'g-04bd965f-eae8-42ae-b557-d503b335e8c8', status: 'done', nodes: [{ id: 'a', goal: 'Собрать риски', state: 'done', executor: 'qwen' }, { id: 'b', goal: 'Свести', state: 'done', executor: 'codex' }] }
  const told = []
  const hub = { call: async (m, p) => {
    if (p.startsWith('/api/jobs?')) return { ok: true, body: { jobs: [] } }
    if (m === 'GET' && p === '/api/graphs?pending=announce') return { ok: true, body: { graphs: told.length ? [] : [graph] } }
    if (m === 'POST' && p === `/api/graphs/${graph.id}/announced`) { told.push(p); return { ok: true, body: {} } }
    return { ok: false, status: 404 }
  } }
  const saved = []
  const n = createAgentNotices({ hub: { call: async (m, p) => p === `/api/graphs/${graph.id}/result`
    ? { ok: true, body: { id: graph.id, truncated: false, nodes: [{ id: 'a', goal: 'Собрать риски', state: 'done', verdict: { verdict: 'pass', reason: 'Полно' }, result: 'Три риска: A, B, C' }, { id: 'b', goal: 'Свести', state: 'done', result: 'Итог' }] } }
    : hub.call(m, p) },
    saveGraphReport: (id, result) => { saved.push([id, result]); return { name: 'otchet-plan-x.md' } } })
  const page = sock()
  n.attach(page, { owner: true })
  await n.look()
  const notice = page.got.find((f) => f.type === 'notice')
  assert.equal(notice.id, graph.id)
  assert.equal(saved.length, 1)
  assert.match(notice.text, /Подробный результат в панели документов/)
  assert.match(notice.text, /План выполнен: 2 из 2 шагов/)
  assert.doesNotMatch(notice.text, /qwen|codex|g-04bd/i)
  await n.ack(graph.id, page)
  assert.equal(told.length, 1)
  await n.look()
  assert.equal(page.got.filter((f) => f.type === 'notice').length, 1)
})

test('the plan report is a plain document with the steps, verdicts and results; written once; bad ids refused', () => {
  const dir = mkdtempSync('jarvis-plan-reports-')
  try {
    const graphId = 'g-04bd965f-eae8-42ae-b557-d503b335e8c8'
    const result = { truncated: true, nodes: [{ goal: 'Собрать риски', state: 'done', verdict: { verdict: 'pass', reason: 'Полно' }, result: 'Три риска' }, { goal: 'Свести', state: 'failed', reason: 'verify-failed', result: '' }] }
    const first = writeGraphReport(dir, graphId, result)
    assert.equal(first.name, 'otchet-plan-04bd965f-eae8-42ae-b557-d503b335e8c8.md')
    assert.notEqual(writeGraphReport(dir, 'g-04bd965f-eae8-ffff-ffff-ffffffffffff', result).name, first.name) // same prefix, different graph: its own document
    const text = readFileSync(join(dir, first.name), 'utf8')
    assert.match(text, /## Шаг 1\. Собрать риски\nСостояние: выполнен; проверка пройдена: Полно\n\nТри риска/)
    assert.match(text, /Состояние: не выполнен \(verify-failed\)\n\n_Результата нет\._/)
    assert.match(text, /сокращена/)
    writeFileSync(join(dir, first.name), 'edited')
    assert.equal(writeGraphReport(dir, graphId, result).name, first.name) // never rewritten
    assert.equal(readFileSync(join(dir, first.name), 'utf8'), 'edited')
    assert.equal(writeGraphReport(dir, '../x', result), null)
    assert.equal(writeGraphReport(dir, graphId, {}), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
