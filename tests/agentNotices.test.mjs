import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAgentNotices, noticeText, plural } from '../bridge/agentNotices.mjs'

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

test('every page gets what is pending, once per connection; a reconnect gets it again; nothing when nothing is over', async () => {
  const hub = fakeHub([])
  const n = createAgentNotices({ hub })
  const a = sock()
  n.attach(a)
  await n.look()
  assert.deepEqual(a.got, [], 'nothing pending: nothing sent')
  hub.jobs.push(job())
  await n.look()
  await n.look()
  assert.deepEqual(a.got.map((f) => [f.type, f.id]), [['notice', 'j-20261201-aaaaaa']], 'once on this page however many looks')
  const b = sock()
  n.attach(b)
  assert.deepEqual(b.got.map((f) => f.type), ['notice'], 'a page that connects gets it at once')
  n.detach(a)
  const a2 = sock()
  n.attach(a2)
  assert.deepEqual(a2.got.map((f) => f.type), ['notice'], 'the same page back after a reconnect: again (it was not said)')
})

test('said in full on one page: told in the hub once, dropped on the others, never sent again — across a bridge restart too', async () => {
  const hub = fakeHub([job()])
  const n = createAgentNotices({ hub })
  const a = sock()
  const b = sock()
  n.attach(a)
  n.attach(b)
  await n.look()
  assert.equal(await n.ack('j-20261201-aaaaaa'), true)
  assert.equal(hub.jobs[0].announcedAt, 'now')
  assert.deepEqual(b.got.map((f) => f.type), ['notice', 'notice_done'])
  assert.equal(await n.ack('j-20261201-aaaaaa'), null, 'a second ack is nothing')
  await n.look()
  const c = sock()
  n.attach(c)
  assert.deepEqual(c.got, [], 'a page that connects later hears nothing of it')
  const restarted = createAgentNotices({ hub })
  const d = sock()
  restarted.attach(d)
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
  n.attach(a)
  assert.equal(a.got[0].text, 'Codex завершил работу. 10 фотографий готовы и добавлены в очередь Instagram.')
})

test('the hub away when a page said it: asked again on the next look, the page is not sent it again meanwhile', async () => {
  const hub = fakeHub([job()])
  const n = createAgentNotices({ hub })
  const a = sock()
  n.attach(a)
  await n.look()
  hub.setFailTell(true)
  assert.equal(await n.ack('j-20261201-aaaaaa'), false)
  const b = sock()
  n.attach(b)
  assert.deepEqual(b.got, [], 'said already: not offered to another page while the hub is away')
  hub.setFailTell(false)
  await n.look()
  assert.equal(hub.jobs[0].announcedAt, 'now')
  assert.ok(a.got.some((f) => f.type === 'notice_done'))
})

test('code review notices name Codex and report the result or reason', () => {
  const code = { type: 'code', by: 'jarvis' }
  assert.equal(noticeText({ ...code, doneBy: 'codex', status: 'done', answer: 'Найдена одна ошибка.\nПодробности в отчёте.' }), 'Codex завершил проверку. Найдена одна ошибка. Подробности в отчёте.')
  assert.equal(noticeText({ ...code, agent: 'codex', status: 'done', answer: 'а'.repeat(650) }), 'Codex завершил проверку. ' + 'а'.repeat(600))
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
      assert.equal(path, `/api/jobs/${id}`)
      return { ok: true, body: { ...code, doneBy: 'codex', answer: 'Проверка прошла успешно.' } }
    },
  }
  const notices = createAgentNotices({ hub })
  const socket = sock()
  notices.attach(socket)
  await notices.look()
  assert.deepEqual(socket.got, [{ type: 'notice', id, text: 'Codex завершил проверку. Проверка прошла успешно.' }])
})
