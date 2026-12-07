import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Owner TZ 06.12.2026: a helper report without its experience block is not a confirmed result — nothing is credited
 * on the helper's word; only what Claude names with --used. A formatted report credits only what was applied.
 */
const calls = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', () => {
    calls.push({ route: req.url, body: JSON.parse(body || '{}') })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, outcome: 'ok', recorded: 1 }))
  })
})
await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
const dir = mkdtempSync(join(tmpdir(), 'team-accept-'))
writeFileSync(join(dir, 'token'), 't'.repeat(40))
process.env.JARVIS_BRIDGE_URL = `http://127.0.0.1:${server.address().port}`
process.env.JARVIS_MEMORY_HUB_TOKEN = join(dir, 'token')
const { acceptReport } = await import('../team/teamMemory.mjs')
const offered = [{ target: 'lesson', id: 12 }, { target: 'lesson', id: 10 }, { target: 'skill', id: 2 }]
const uses = () => calls.filter((c) => c.route === '/memory/use').map((c) => c.body)

test.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })

test('an unformatted report (no experience block) credits nothing on its own «used:» list', async () => {
  calls.length = 0
  const job = { id: 'j-q1', doneBy: 'qwen', answer: '1. проверка\n\nused:\n- lesson#12\n- lesson#10\n' }
  const r = await acceptReport({ job, project: 'tech', evidence: 'Claude проверил вручную', ok: true, offered })
  assert.equal(r.experienceBlock, false)
  assert.equal(r.verification.outcome, 'accepted-unformatted')
  assert.deepEqual(uses(), [])
  assert.equal(r.usageRecorded, 0)
})

test('an unformatted report credits nothing even with Claude’s --used; a formatted one credits only Claude’s list', async () => {
  calls.length = 0
  await acceptReport({ job: { id: 'j-q2', doneBy: 'qwen', answer: 'used:\n- lesson#12\n' }, project: 'tech', evidence: 'x', ok: true, offered, used: ['lesson#12'] })
  assert.deepEqual(uses(), [])
  const job = { id: 'j-q3', doneBy: 'codex', answer: '```experience\n{"result":"ok","used":["lesson#12","lesson#10"]}\n```' }
  await acceptReport({ job, project: 'tech', evidence: 'Claude проверил вручную', ok: true, offered, used: ['lesson#12'] })
  assert.deepEqual(uses().map((u) => [u.actFor, u.target, u.id, u.event]), [['codex', 'lesson', 12, 'succeeded']])
})

test('a block without result/used is not a formatted report', async () => {
  calls.length = 0
  const r = await acceptReport({ job: { id: 'j-q4', doneBy: 'codex', answer: '```experience\n{}\n```' }, project: 'tech', evidence: 'x', ok: true, offered })
  assert.equal(r.verification.outcome, 'accepted-unformatted')
  assert.deepEqual(uses(), [])
})

test('a formatted report credits only the offered records it used, not everything offered', async () => {
  calls.length = 0
  const job = { id: 'j-c1', doneBy: 'codex', answer: 'ok\n```experience\n{"result":"ok","used":["skill#2","lesson#99"],"proposals":[]}\n```' }
  const r = await acceptReport({ job, project: 'tech', evidence: 'Claude: тесты прошли', ok: true, offered })
  assert.equal(r.verification.outcome, 'accepted')
  assert.deepEqual(uses().map((u) => [u.target, u.id, u.event]), [['skill', 2, 'succeeded']])
})
