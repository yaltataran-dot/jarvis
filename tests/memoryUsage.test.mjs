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
import { createUsageLog } from '../bridge/memoryUsage.mjs'

const T = { claude: 'c'.repeat(40), hub: 'h'.repeat(40), instagram: 'i'.repeat(40) }
const sha = (t) => createHash('sha256').update(t).digest('hex')

function base() {
  const dir = mkdtempSync(join(tmpdir(), 'memuse-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  return { dir, kb, mem, usage: createUsageLog(kb[DB]) }
}

test('usage: offered then succeeded counts once per task, skills keep their counters, unknown ids are not logged', () => {
  const { dir, kb, mem, usage } = base()
  try {
    const skill = mem.skills.add({ project: 'tech', name: 'Перезапуск моста', appliesWhen: 'после выкладки', steps: ['systemctl restart jarvis-bridge', 'curl /health'], provenance: 'extracted' })
    assert.equal(usage.record({ taskRef: 'j-1', principal: 'codex', target: 'skill', id: skill.id, event: 'offered' }), true)
    assert.equal(usage.record({ taskRef: 'j-1', principal: 'codex', target: 'skill', id: skill.id, event: 'offered' }), false, 'a repeat is not counted')
    assert.equal(usage.record({ taskRef: 'j-1', principal: 'codex', target: 'skill', id: 9999, event: 'offered' }), false)
    assert.equal(usage.outcome('j-1', true, { principal: 'claude' }), 1)
    assert.equal(usage.outcome('j-1', true, { principal: 'claude' }), 0, 'a repeated verdict changes nothing')
    const row = kb[DB].prepare('SELECT uses, successes, failures FROM skills WHERE id = ?').get(skill.id)
    assert.deepEqual({ ...row }, { uses: 1, successes: 1, failures: 0 })
    assert.deepEqual(usage.recent({ target: 'skill' }).map((u) => [u.taskRef, u.id, u.outcome]), [['j-1', skill.id, 'succeeded']])
    assert.throws(() => usage.record({ taskRef: 'j-2', principal: 'x', target: 'episode', id: 1, event: 'offered' }))
  } finally {
    kb.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('usage table is additive: reopening keeps it and the schema version stays 3', () => {
  const { dir, kb, usage } = base()
  kb[DB].prepare("INSERT INTO knowledge (kind, project, question, answer, provenance, confidence, source, created_at, updated_at) VALUES ('fact','tech','q','a','user-explicit','verified','seed',datetime(),datetime())").run()
  usage.record({ taskRef: 'j-9', principal: 'claude', target: 'knowledge', id: 1, event: 'offered' })
  kb.close?.()
  const again = openKnowledge({ dir })
  try {
    assert.equal(again.schemaVersion, 3)
    createUsageLog(again[DB])
    assert.equal(again[DB].prepare('SELECT COUNT(*) AS n FROM memory_usage').get().n, 1)
  } finally {
    again.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

async function door({ rate } = {}) {
  const b = base()
  const file = join(b.dir, 'tokens.json')
  writeFileSync(file, JSON.stringify(Object.fromEntries(Object.entries(T).map(([id, t]) => [sha(t), id]))))
  chmodSync(file, 0o600)
  let clock = Date.parse('2026-12-06T12:00:00Z')
  const handle = createMemoryHttp({ api: createMemoryApi({ kb: b.kb, mem: b.mem }), usage: b.usage, tokens: tokenStore(file), rate, now: () => clock })
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res))) res.end()
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${server.address().port}`
  const call = async (route, token, body) => {
    const r = await fetch(`${url}/memory/${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    return { status: r.status, json: await r.json() }
  }
  return { ...b, file, call, tick: (ms) => (clock += ms), close: () => { server.close(); b.kb.close?.(); rmSync(b.dir, { recursive: true, force: true }) } }
}

test('the use route: only the lead and the gateway log use; others are refused', async () => {
  const d = await door()
  try {
    const k = d.kb.add({ kind: 'fact', project: 'tech', question: 'порт моста', answer: '8787', provenance: 'user-explicit' })
    d.kb.confirm(k.id)
    let r = await d.call('use', T.hub, { actFor: 'codex', taskRef: 'j-5', target: 'knowledge', id: k.id, event: 'offered' })
    assert.equal(r.json.recorded, 1)
    // No wholesale outcome for a whole task any more (codex audit 06.12): record by record, only what was offered.
    r = await d.call('use', T.claude, { taskRef: 'j-5', outcome: 'succeeded' })
    assert.equal(r.status, 400)
    assert.equal(r.json.code, 'per-record-only')
    r = await d.call('use', T.claude, { taskRef: 'j-5', target: 'knowledge', id: k.id, event: 'succeeded' })
    assert.equal(r.json.recorded, 1)
    r = await d.call('use', T.instagram, { taskRef: 'j-5', target: 'knowledge', id: k.id, event: 'offered' })
    assert.equal(r.status, 403)
    r = await d.call('use', T.hub, { taskRef: '', target: 'knowledge', id: k.id, event: 'offered' })
    assert.equal(r.status, 400)
    assert.deepEqual(d.kb[DB].prepare('SELECT principal, event FROM memory_usage ORDER BY id').all().map((x) => `${x.principal}:${x.event}`), ['codex:offered', 'claude:succeeded'])
  } finally {
    d.close()
  }
})

test('rate limit per principal: the minute and the day; one helper does not starve another', async () => {
  const d = await door({ rate: { perMinute: 3, perDay: 5 } })
  try {
    const ask = (t) => d.call('search', t, { project: 'tech', text: 'мост' })
    for (let i = 0; i < 3; i++) assert.equal((await ask(T.claude)).status, 200)
    assert.equal((await ask(T.claude)).status, 429)
    assert.equal((await ask(T.hub)).status, 403, 'the hub alone has no read right, but it is not rate-limited by Claude')
    d.tick(61_000)
    assert.equal((await ask(T.claude)).status, 200)
    assert.equal((await ask(T.claude)).status, 200)
    assert.equal((await ask(T.claude)).status, 429, 'the day is spent')
  } finally {
    d.close()
  }
})

test('a revoked token stops working at once, without a restart', async () => {
  const d = await door()
  try {
    assert.equal((await d.call('search', T.claude, { project: 'tech', text: 'мост' })).status, 200)
    writeFileSync(d.file, JSON.stringify({ [sha(T.hub)]: 'hub' }))
    chmodSync(d.file, 0o600)
    const st = Date.now() / 1000 + 5
    const { utimesSync } = await import('node:fs')
    utimesSync(d.file, st, st)
    assert.equal((await d.call('search', T.claude, { project: 'tech', text: 'мост' })).status, 401)
  } finally {
    d.close()
  }
})

test('a task description finds the relevant kind: content words only, every kind ranked together', async () => {
  const { contentWords } = await import('../bridge/memoryApi.mjs')
  assert.equal(contentWords('Write the script that rebuilds the web page and the rollback'), 'script rebuilds web page rollback')
  assert.equal(contentWords('Сделай проверку для моста и его тестов'), 'проверку моста тестов')
  const { dir, kb, mem } = base()
  try {
    const api = createMemoryApi({ kb, mem })
    const owner = { id: 'owner', role: 'owner', read: ['tech'], write: ['tech'], confirm: ['tech'], actFor: [] }
    for (let i = 0; i < 4; i++) {
      const l = mem.lessons.record({ project: 'tech', problem: `The test number ${i} failed and the fix was in the code` })
      mem.lessons.setFix(l.id, 'Fixed the code and the test', { provenance: 'user-confirmed', verification: 'ran it' })
    }
    const s = api.submit('codex', { project: 'tech', type: 'skill', topic: 'Rebuild the web page', text: 'vite build with production env\ncopy mediapipe\nswitch current symlink', checks: 'page loads' })
    mem.skills.verify(s.id, { provenance: 'user-confirmed' })
    const r = api.search({ id: 'hub', actFor: 'codex' }, { project: 'tech', text: 'Write a script that rebuilds the web page with vite and switches the current symlink', limit: 3, mode: 'any' })
    assert.equal(r.items[0].target, 'skill', JSON.stringify(r.items.map((i) => `${i.target}#${i.id}`)))
    assert.ok(owner)
  } finally {
    kb.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
