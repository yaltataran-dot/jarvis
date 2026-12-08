import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openKnowledge, DB } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createMemoryApi } from '../bridge/memoryApi.mjs'
import { createMemoryHttp, tokenStore } from '../bridge/memoryHttp.mjs'

const T = { claude: 'c'.repeat(40), hub: 'h'.repeat(40), owner: 'o'.repeat(40), instagram: 'i'.repeat(40) }
const sha = (t) => createHash('sha256').update(t).digest('hex')

async function stand({ withApi = true, mode = 0o600, withUsage = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memhttp-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  const file = join(dir, 'tokens.json')
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(T).map(([id, t]) => [sha(t), id]))))
  chmodSync(file, mode)
  const api = withApi ? createMemoryApi({ kb, mem }) : null
  const usage = withUsage ? (await import('../bridge/memoryUsage.mjs')).createUsageLog(kb[DB]) : undefined
  const handle = createMemoryHttp({ api, tokens: tokenStore(file), ...(usage ? { usage } : {}) })
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) {
      res.writeHead(299)
      res.end('passed on')
    }
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (path, { token, body, headers = {}, method = 'POST' } = {}) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body ?? {})) : undefined,
    })
    const text = await r.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: r.status, json, text }
  }
  const _usage = usage
  const audit = () => kb[DB].prepare('SELECT principal, via, action, outcome, detail FROM memory_audit ORDER BY id').all()
  return { kb, mem, usage: _usage, call, audit, file, close: () => { server.close(); kb.close?.(); rmSync(dir, { recursive: true, force: true }) } }
}

test('the memory door: only /memory/* is taken; others pass on', async () => {
  const s = await stand()
  try {
    assert.equal((await s.call('/health', { method: 'GET' })).status, 299)
    assert.equal((await s.call('/memory/nope', { token: T.claude })).status, 404)
    assert.equal((await s.call('/memory/search', { token: T.claude, method: 'GET' })).status, 404)
  } finally {
    s.close()
  }
})

test('the memory door: no token, a wrong token or a token naming the owner is refused', async () => {
  const s = await stand()
  try {
    for (const token of [undefined, 'x'.repeat(40), T.owner]) {
      const r = await s.call('/memory/search', { token, body: { project: 'jarvis', text: 'тест' } })
      assert.equal(r.status, 401, String(token))
    }
    assert.equal(s.audit().length, 0, 'unauthenticated calls never reach the API')
  } finally {
    s.close()
  }
})

test('the memory door: a token file others can read is not trusted', async () => {
  const s = await stand({ mode: 0o644 })
  try {
    assert.equal((await s.call('/memory/search', { token: T.claude, body: { project: 'tech', text: 'x' } })).status, 401)
  } finally {
    s.close()
  }
})

test('the memory door: calls through the proxy or from a page are refused even with a token', async () => {
  const s = await stand()
  try {
    for (const headers of [{ 'x-forwarded-for': '1.2.3.4' }, { forwarded: 'for=1.2.3.4' }, { origin: 'https://jarvis.example.invalid' }]) {
      const r = await s.call('/memory/search', { token: T.claude, headers, body: { project: 'tech', text: 'x' } })
      assert.equal(r.status, 403, JSON.stringify(headers))
      assert.equal(r.json.code, 'local-only')
    }
  } finally {
    s.close()
  }
})

test('the memory door: rights come from the token, not the body', async () => {
  const s = await stand()
  try {
    // A body that claims to be the owner changes nothing.
    let r = await s.call('/memory/submit', { token: T.claude, body: { id: 'owner', role: 'owner', project: 'shared', type: 'fact', text: 'Личное' } })
    assert.equal(r.status, 403)
    r = await s.call('/memory/submit', { token: T.instagram, body: { project: 'jarvis', type: 'fact', text: 'Чужой проект' } })
    assert.equal(r.status, 403)
    r = await s.call('/memory/search', { token: T.instagram, body: { project: 'jarvis', text: 'проект' } })
    assert.equal(r.status, 403)
    // The hub speaks only for the agents it may, and the audit says it did.
    r = await s.call('/memory/submit', { token: T.hub, body: { actFor: 'codex', project: 'tech', type: 'solution', question: 'Как проверить мост', text: 'curl /health отвечает ok' } })
    assert.equal(r.status, 201, r.text)
    assert.equal(r.json.outcome, 'candidate')
    r = await s.call('/memory/submit', { token: T.hub, body: { actFor: 'claude', project: 'tech', type: 'fact', text: 'Подмена руководителя' } })
    assert.equal(r.status, 403)
    r = await s.call('/memory/submit', { token: T.hub, body: { project: 'tech', type: 'fact', text: 'Хаб сам по себе' } })
    assert.equal(r.status, 403)
    const viaHub = s.audit().filter((a) => a.via === 'hub')
    assert.ok(viaHub.some((a) => a.principal === 'codex' && a.action === 'submit'))
  } finally {
    s.close()
  }
})

test('the memory door: a candidate from Codex is confirmed by Claude with evidence, then found; Claude cannot confirm its own', async () => {
  const s = await stand()
  try {
    const sub = await s.call('/memory/submit', { token: T.hub, body: { actFor: 'codex', project: 'tech', type: 'solution', question: 'Как перезапустить мост JARVIS', text: 'systemctl restart jarvis-bridge в тихое время' } })
    const id = sub.json.id
    let r = await s.call('/memory/search', { token: T.claude, body: { project: 'tech', text: 'перезапустить мост' } })
    assert.equal(r.json.items.length, 0, 'a candidate is not knowledge yet')
    r = await s.call('/memory/candidates', { token: T.claude, body: { project: 'tech' } })
    assert.deepEqual(r.json.items.map((i) => i.id), [id])
    r = await s.call('/memory/review', { token: T.claude, body: { id, decision: 'confirm' } })
    assert.equal(r.json.code, 'evidence-required')
    r = await s.call('/memory/review', { token: T.claude, body: { id, decision: 'confirm', evidence: 'проверено: unit-файл и журнал' } })
    assert.equal(r.status, 200, r.text)
    assert.ok(s.audit().some((a) => a.principal === 'claude' && a.action === 'review' && JSON.parse(a.detail).evidence === 'проверено: unit-файл и журнал'))
    r = await s.call('/memory/search', { token: T.hub, body: { actFor: 'qwen', project: 'tech', text: 'перезапустить мост' } })
    assert.deepEqual(r.json.items.map((i) => i.id), [id])

    const own = await s.call('/memory/submit', { token: T.claude, body: { project: 'tech', type: 'fact', text: 'Порт моста 8787' } })
    r = await s.call('/memory/review', { token: T.claude, body: { id: own.json.id, decision: 'confirm', evidence: 'сам проверил' } })
    assert.equal(r.status, 403)
    assert.equal(r.json.code, 'self')
  } finally {
    s.close()
  }
})

test('the memory door: secrets are refused and never reach the audit', async () => {
  const s = await stand()
  try {
    const secret = 'sk-ant-api03-' + 'Z'.repeat(40)
    const r = await s.call('/memory/submit', { token: T.claude, body: { project: 'tech', type: 'fact', text: `ключ API ${secret}` } })
    assert.equal(r.status, 422)
    assert.ok(!JSON.stringify(s.audit()).includes('Z'.repeat(20)))
    assert.equal(s.kb[DB].prepare("SELECT COUNT(*) AS n FROM knowledge WHERE answer LIKE '%ZZZZ%'").get().n, 0)
  } finally {
    s.close()
  }
})

test('the memory door: bad bodies and an unmigrated memory', async () => {
  const s = await stand()
  try {
    assert.equal((await s.call('/memory/search', { token: T.claude, body: '{oops' })).status, 400)
    assert.equal((await s.call('/memory/search', { token: T.claude, body: '[]' })).status, 400)
    assert.equal((await s.call('/memory/submit', { token: T.claude, body: { project: 'tech', type: 'fact', text: 'я'.repeat(20000) } })).status, 413)
  } finally {
    s.close()
  }
  const off = await stand({ withApi: false })
  try {
    assert.equal((await off.call('/memory/search', { token: T.claude, body: {} })).status, 503)
  } finally {
    off.close()
  }
})

test('the dialog does not see a helper candidate until it is confirmed', async () => {
  const { recall } = await import('../bridge/recall.mjs')
  const { DEFAULT_PRINCIPALS } = await import('../bridge/memoryApi.mjs')
  const s = await stand()
  try {
    const sub = await s.call('/memory/submit', { token: T.instagram, body: { project: 'yug-transfer', type: 'fact', question: 'Тариф на Крым', text: 'Тариф на Крым сорок два рубля за километр' } })
    const lesson = await s.call('/memory/submit', { token: T.instagram, body: { project: 'yug-transfer', type: 'lesson', question: 'Публикация Instagram падает на видео', text: 'Перекодировать видео в H.264' } })
    assert.equal(sub.status, 201, sub.text)
    assert.equal(lesson.status, 201, lesson.text)
    const seen = () => recall(s.mem, 'тариф на Крым', { project: 'yug-transfer' })
    let r = seen()
    assert.deepEqual(r.knowledge.map((k) => k.id), [])
    // The same lesson is matched by the dialog's own lesson search once it is not a helper's unreviewed one.
    assert.deepEqual(s.mem.lessons.match('Публикация Instagram падает на видео', { project: 'yug-transfer' }).map((l) => l.id), [])
    s.kb[DB].prepare("UPDATE lessons SET source = '' WHERE id = ?").run(lesson.json.id)
    assert.deepEqual(s.mem.lessons.match('Публикация Instagram падает на видео', { project: 'yug-transfer' }).map((l) => l.id), [lesson.json.id])
    // The owner confirms in the dialog; then JARVIS applies it.
    const owner = DEFAULT_PRINCIPALS.find((p) => p.id === 'owner')
    const api = createMemoryApi({ kb: s.kb, mem: s.mem })
    assert.equal(api.review(owner, { id: sub.json.id, decision: 'confirm' }).ok, true)
    r = seen()
    assert.deepEqual(r.knowledge.map((k) => k.id), [sub.json.id])
  } finally {
    s.close()
  }
})

test('one helper is cut off at once by name, the hub and the others keep working (owner TZ: immediate revocation)', async () => {
  const s = await stand()
  try {
    const ask = (actFor) => s.call('/memory/search', { token: T.hub, body: { actFor, project: 'tech', text: 'мост' } })
    assert.equal((await ask('qwen')).status, 200)
    const { writeFileSync, chmodSync, utimesSync } = await import('node:fs')
    const raw = JSON.parse((await import('node:fs')).readFileSync(s.file, 'utf8'))
    writeFileSync(s.file, JSON.stringify({ ...raw, revoked: ['qwen'] }))
    chmodSync(s.file, 0o600)
    utimesSync(s.file, new Date(), new Date(Date.now() + 5000))
    const r = await ask('qwen')
    assert.equal(r.status, 403)
    assert.equal(r.json.code, 'revoked')
    assert.equal((await ask('codex')).status, 200)
    assert.equal((await s.call('/memory/search', { token: T.claude, body: { project: 'tech', text: 'мост' } })).status, 200)
  } finally {
    s.close()
  }
})

test('usage is attributed only as the API delegation allows: no owner, no agent a caller may not speak for (codex audit)', async () => {
  const s = await stand()
  try {
    const use = (token, actFor) => s.call('/memory/use', { token, body: { actFor, taskRef: 't-1', outcome: 'succeeded' } })
    assert.equal((await use(T.hub, 'owner')).json.code, 'bad-actfor')
    assert.equal((await use(T.hub, 'instagram')).json.code, 'bad-actfor')
    assert.equal((await use(T.claude, 'codex')).json.code, 'bad-actfor')
    // Allowed callers pass the check (this stand has no usage log, so they stop at memory-off).
    assert.equal((await use(T.hub, 'qwen')).json.code, 'memory-off')
  } finally {
    s.close()
  }
})

test('outcomes are per record, only for a record given to that task, and only one of success/failure (codex audit)', async () => {
  const s = await stand({ withUsage: true })
  try {
    const rec = s.kb.add({ project: 'tech', question: 'Где стенд?', answer: 'В /root', provenance: 'user-explicit' })
    const use = (body) => s.call('/memory/use', { token: T.hub, body: { actFor: 'codex', taskRef: 'j-1', ...body } })
    assert.equal((await use({ outcome: 'succeeded' })).json.code, 'per-record-only')
    assert.equal((await use({ target: 'knowledge', id: rec.id, event: 'succeeded' })).json.code, 'not-offered')
    assert.equal((await use({ target: 'knowledge', id: rec.id, event: 'offered' })).json.recorded, 1)
    assert.equal((await use({ target: 'knowledge', id: rec.id, event: 'succeeded' })).json.recorded, 1)
    assert.equal((await use({ target: 'knowledge', id: rec.id, event: 'failed' })).json.code, 'outcome-set')
    assert.equal((await use({ taskRef: 'j-2', target: 'knowledge', id: rec.id, event: 'failed' })).json.code, 'not-offered')
  } finally {
    s.close()
  }
})
