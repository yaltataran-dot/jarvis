import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DB, openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createMemoryApi } from '../bridge/memoryApi.mjs'
import { createUsageLog } from '../bridge/memoryUsage.mjs'
import { createPending } from '../bridge/memoryCapture.mjs'
import { readBack } from '../bridge/confirmedFacts.mjs'
import { createMemoryOwner, createMemoryOwnerHttp, prepareMemoryDecision, offerMemoryDecision, settleMemoryDecision, siteVerified } from '../bridge/memoryOwner.mjs'

let dir, kb, mem, api, owner, usage, clock
const now = () => new Date(clock)

beforeEach(() => {
  clock = Date.parse('2026-12-06T12:00:00Z')
  dir = mkdtempSync(join(tmpdir(), 'jarvis-memory-owner-'))
  kb = openKnowledge({ dir, now })
  mem = createMemory(kb, { now })
  api = createMemoryApi({ kb, mem, now })
  usage = createUsageLog(kb[DB], { now })
  owner = createMemoryOwner({ kb, mem, api, usage, now })
})

afterEach(() => {
  kb.close()
  rmSync(dir, { recursive: true, force: true })
})

function candidate(overrides = {}) {
  const submitted = api.submit('codex', {
    project: 'tech', type: 'fact', question: 'Where is the fixture?', text: 'In the test directory', ...overrides,
  })
  assert.equal(submitted.ok, true)
  return { target: submitted.target, id: submitted.id }
}

test('voice read-back stages one decision and plain yes on the next turn confirms an agent candidate', () => {
  const record = candidate()
  const pending = createPending({ now: () => clock })
  const proposal = prepareMemoryDecision(owner, { ...record, decision: 'confirm' })
  assert.equal(proposal.ok, true)
  assert.equal(kb.get(record.id).verified, false)
  assert.equal(offerMemoryDecision(pending, proposal, 'Запись сохранена.', readBack), false)
  assert.equal(settleMemoryDecision(owner, pending, 'да'), null)
  assert.equal(offerMemoryDecision(pending, proposal, `${proposal.readBack}?`, readBack), true)
  assert.equal(offerMemoryDecision(pending, proposal, proposal.readBack, readBack), false)
  assert.equal(settleMemoryDecision(owner, pending, 'да, расскажи подробнее').outcome, 'cancelled')
  assert.equal(kb.get(record.id).verified, false)
  assert.equal(settleMemoryDecision(owner, pending, 'да'), null)
  assert.equal(offerMemoryDecision(pending, proposal, proposal.readBack, readBack), true)
  assert.equal(settleMemoryDecision(owner, pending, 'Да.').outcome, 'confirmed')
  assert.equal(kb.get(record.id).verified, true)
  assert.equal(owner.history()[0].principal, 'owner')
})

test('voice decision expires after two minutes and refuses ambiguous or unknown ids', () => {
  const record = candidate()
  const pending = createPending({ now: () => clock })
  assert.equal(prepareMemoryDecision(owner, { id: record.id, decision: 'confirm' }).code, 'exact-target-required')
  assert.equal(prepareMemoryDecision(owner, { target: record.target, decision: 'confirm' }).code, 'exact-target-required')
  assert.equal(prepareMemoryDecision(owner, { ...record, id: record.id + 1, decision: 'confirm' }).code, 'not-found')
  const proposal = prepareMemoryDecision(owner, { ...record, decision: 'reject' })
  assert.equal(offerMemoryDecision(pending, proposal, proposal.readBack, readBack), true)
  clock += 120_001
  assert.equal(settleMemoryDecision(owner, pending, 'да'), null)
  assert.equal(kb.get(record.id).status, 'active')
})

test('archive needs an owner and a reason, keeps a verified skill and its decision history', () => {
  const skill = candidate({ type: 'skill', question: 'Check the fixtures', text: 'Run the tests', checks: 'the tests pass' })
  assert.equal(owner.decide({ ...skill, decision: 'confirm' }).outcome, 'confirmed')
  const archive = { ...skill, decision: 'archive', evidence: 'Outdated after the review' }
  assert.equal(api.review('claude', archive).code, 'owner-required')
  assert.equal(api.review('owner', archive).code, 'no-principal')
  assert.equal(owner.decide({ ...archive, evidence: ' ' }).code, 'reason-required')
  assert.equal(owner.decide(archive).outcome, 'archived')
  assert.equal(owner.read(skill).record.status, 'retired')
  assert.deepEqual(owner.history().map((row) => row.outcome), ['archived', 'no-principal', 'owner-required', 'confirmed'])
  assert.deepEqual(JSON.parse(owner.history()[0].detail), { evidence: archive.evidence })
})

test('owner can review private records but the decision evidence still goes through the secret check', () => {
  const fact = kb.add({ project: 'shared', answer: 'Owner’s private detail', provenance: 'user-explicit' })
  const archive = { target: 'knowledge', id: fact.id, decision: 'archive' }
  assert.equal(owner.decide({ ...archive, evidence: 'password=do-not-store-this' }).code, 'secret')
  assert.equal(kb.get(fact.id).status, 'active')
  assert.equal(owner.decide({ ...archive, evidence: 'Личный и устаревший номер +7 978 123-45-67' }).outcome, 'archived')
  assert.equal(JSON.stringify(owner.history()).includes('do-not-store-this'), false)
})

test('queue filters and learning reports preserve conflicts, author and verification state', () => {
  const original = kb.add({ project: 'tech', question: 'Where is the fixture?', answer: 'In the source directory', provenance: 'user-explicit' })
  const conflict = candidate()
  const older = candidate({ question: 'What is the fixture format?', text: 'JSON' })
  assert.equal(owner.decide({ ...older, decision: 'confirm' }).outcome, 'confirmed')
  const queue = owner.candidates({ project: 'tech', type: 'knowledge', author: 'codex', source: 'agent:codex', relatedId: original.id })
  assert.deepEqual(queue.items.map((row) => row.id), [conflict.id])
  assert.equal(queue.items[0].candidate, true)
  assert.deepEqual(owner.learned({ author: 'agent:codex' }).items.map((row) => row.learningStatus), ['подтверждено', 'кандидат'])
  assert.ok(owner.learned().items.some((row) => row.id === conflict.id && row.candidate))
  clock += 86_400_000
  assert.deepEqual(owner.learned().items, [])
})

test('repeat explanation distinguishes a candidate, a confirmed lesson, and an offer for this exchange', () => {
  const lesson = candidate({ type: 'lesson', question: 'Fixture parser timeout', text: 'Check the parser deadline' })
  const previous = { text: 'Fixture parser timeout', answer: 'The parser timed out', project: 'tech', at: clock, taskRef: 'dialog:fixture' }
  assert.match(owner.whyRepeated({ ...previous, text: 'Unrelated question', answer: '' }).message, /не было/)
  assert.match(owner.whyRepeated(previous).items[0].explanation, /кандидатом/)
  assert.equal(owner.decide({ ...lesson, decision: 'confirm' }).outcome, 'confirmed')
  usage.record({ ...lesson, principal: 'owner', taskRef: 'dialog:other', event: 'offered' })
  assert.match(owner.whyRepeated(previous).items[0].explanation, /не попал/)
  usage.record({ ...lesson, principal: 'owner', taskRef: previous.taskRef, event: 'offered' })
  assert.match(owner.whyRepeated(previous).items[0].explanation, /передан в контекст/)
  assert.ok(owner.used({ type: 'lesson' }).items.some((item) => item.taskRef === previous.taskRef))
})

const site = 'https://jarvis.example.invalid'
const dev = 'http://localhost:5173'
const SECRET = 's'.repeat(48)
const handlers = new Map()
let routeClock = Date.parse('2026-12-06T19:00:00Z')
async function route(path, body, headers = {}, method = 'POST', remoteAddress = '127.0.0.1', allowDev = false) {
  const devOrigin = (origin) => origin === dev
  // One handler per mode, as in the bridge: its one-time confirmations live between requests.
  if (!handlers.has(allowDev)) handlers.set(allowDev, createMemoryOwnerHttp({ owner, originAllowed: (origin) => [site, dev].includes(origin), devOrigin,
    verify: (req) => siteVerified(req, { secret: SECRET, allowDev, devOrigin }), now: () => routeClock }))
  const handler = handlers.get(allowDev)
  const req = { socket: { remoteAddress }, url: `/owner/memory/${path}`, method, headers: { 'content-type': 'application/json', ...headers },
    async *[Symbol.asyncIterator]() { yield body } }
  const res = {
    writeHead(status, headersOut) { this.status = status; this.headers = headersOut },
    end(data) { this.body = JSON.parse(data) },
  }
  await handler(req, res)
  return res
}

test('owner routes need the site secret Caddy adds; forged proxy headers or a dev origin alone are refused', async () => {
  const headers = { origin: site, 'x-jarvis-site': SECRET }
  assert.equal((await route('candidates', '{}')).status, 403)
  assert.equal((await route('candidates', '{}', { origin: site })).status, 403)
  // What any local process can write (Claude review: X-Forwarded-For/Host/Origin prove nothing).
  assert.equal((await route('candidates', '{}', { origin: site, host: 'jarvis.example.invalid', 'x-forwarded-for': '192.0.2.1' })).status, 403)
  assert.equal((await route('candidates', '{}', { ...headers, 'x-jarvis-site': 'x'.repeat(48) })).status, 403)
  assert.equal((await route('candidates', '{}', { ...headers, 'x-jarvis-site': SECRET.slice(1) })).status, 403)
  assert.equal((await route('candidates', '{}', { ...headers, origin: 'https://other.invalid' })).status, 403)
  assert.equal((await route('candidates', '{}', headers, 'POST', '192.0.2.2')).status, 403)
  assert.equal((await route('candidates', '{}', { origin: dev })).status, 403, 'a dev page only with JARVIS_MEMORY_OWNER_DEV=1')
  assert.equal((await route('candidates', '{}', { origin: dev }, 'POST', '127.0.0.1', true)).status, 200)
  assert.equal((await route('candidates', '{}', headers, 'GET')).status, 405)
  assert.equal((await route('candidates', '{}', { ...headers, 'content-type': 'text/plain' })).status, 415)
  assert.equal((await route('candidates', '{', headers)).status, 400)
  assert.equal((await route('candidates', 'null', headers)).status, 400)
  assert.equal((await route('candidates', ' '.repeat(4097), headers)).status, 413)
  const record = candidate()
  assert.equal((await route('candidates', '{}', headers)).body.items.length, 1)
  const op = { target: record.target, id: record.id, decision: 'reject' }
  // No decision without a server-issued confirmation for exactly this operation (owner TZ: bound, time-limited, single use).
  assert.equal((await route('decide', JSON.stringify(op), headers)).body.code, 'confirmation-required')
  const prep = (await route('prepare', JSON.stringify(op), headers)).body
  assert.match(prep.readBack, /^Отклонить /)
  assert.equal((await route('decide', JSON.stringify({ ...op, decision: 'confirm', confirmToken: prep.confirmToken }), headers)).body.code, 'confirmation-mismatch')
  // The mismatch spent the token: a replay of it is refused too.
  assert.equal((await route('decide', JSON.stringify({ ...op, confirmToken: prep.confirmToken }), headers)).body.code, 'confirmation-required')
  const late = (await route('prepare', JSON.stringify(op), headers)).body
  routeClock += 121_000
  assert.equal((await route('decide', JSON.stringify({ ...op, confirmToken: late.confirmToken }), headers)).body.code, 'confirmation-required', 'expired')
  const ok = (await route('prepare', JSON.stringify({ ...op, evidence: 'prepared reason' }), headers)).body
  // The second request cannot swap the evidence: what was prepared is what runs.
  assert.equal((await route('decide', JSON.stringify({ ...op, evidence: 'swapped', confirmToken: ok.confirmToken }), headers)).body.outcome, 'rejected')
  assert.match((await route('candidates', '{"history":true}', headers)).body.history[0].detail, /prepared reason/)
  assert.equal((await route('decide', JSON.stringify({ ...op, confirmToken: ok.confirmToken }), headers)).body.code, 'confirmation-required', 'replay')
  assert.equal((await route('candidates', '{"history":true}', headers)).body.history[0].targetId, record.id)
})

test('«забудь …» only proposes: number and text read back, archived on «да» within 2 min, once; «нет» keeps it (owner TZ 06.12)', async () => {
  const { forget } = await import('../bridge/memoryCapture.mjs')
  const rec = kb.add({ project: 'jarvis', question: 'тестовая метка Сириус', answer: 'Метка Сириус: контрольное слово кобальт', provenance: 'user-explicit' })
  const said = forget({ kb, mem }, 'забудь метку Сириус', { confirm: true })
  assert.equal(said.action, 'propose')
  assert.equal(said.id, rec.id)
  assert.equal(kb.get(rec.id).status, 'active', 'nothing changed by the words alone')
  const pending = createPending({ now: () => clock })
  const proposal = prepareMemoryDecision(owner, { target: 'knowledge', id: rec.id, decision: 'archive', evidence: 'Владелец голосом: «забудь метку Сириус»' })
  assert.equal(proposal.readBack, `Архивировать запись номер ${rec.id}`)
  // «нет»: declined, the record stays.
  assert.equal(offerMemoryDecision(pending, proposal, `${proposal.readBack}: «${proposal.subject}». Отправить в архив?`, readBack), true)
  assert.equal(settleMemoryDecision(owner, pending, 'нет').outcome, 'declined')
  assert.equal(kb.get(rec.id).status, 'active')
  // Late «да» (over two minutes): nothing.
  offerMemoryDecision(pending, proposal, `${proposal.readBack}: «${proposal.subject}». Да?`, readBack)
  clock += 121_000
  assert.notEqual(settleMemoryDecision(owner, pending, 'да')?.outcome, 'archived')
  assert.equal(kb.get(rec.id).status, 'active')
  // «да» in time: archived, logged; the same «да» again does nothing more.
  offerMemoryDecision(pending, proposal, `${proposal.readBack}: «${proposal.subject}». Да?`, readBack)
  assert.equal(settleMemoryDecision(owner, pending, 'да').outcome, 'archived')
  assert.equal(kb.get(rec.id).status, 'retired')
  assert.equal(settleMemoryDecision(owner, pending, 'да'), null)
  assert.equal(owner.history()[0].outcome, 'archived')
  // Nothing is lost: the owner restores it, with a reason; only an archived record can be restored.
  const back = prepareMemoryDecision(owner, { target: 'knowledge', id: rec.id, decision: 'restore', evidence: 'вернуть, нужна' })
  assert.equal(back.readBack, `Восстановить из архива запись номер ${rec.id}`)
  assert.equal(owner.decide(back.pending.input).outcome, 'restored')
  assert.equal(kb.get(rec.id).status, 'active')
  assert.equal(prepareMemoryDecision(owner, { target: 'knowledge', id: rec.id, decision: 'restore', evidence: 'ещё раз' }).code, 'not-archived')
  assert.equal(prepareMemoryDecision(owner, { target: 'knowledge', id: rec.id, decision: 'restore' }).code, 'reason-required')
  // Helpers can neither archive nor restore.
  assert.equal(api.review({ id: 'hub', actFor: 'codex' }, { target: 'knowledge', id: rec.id, decision: 'archive', evidence: 'x' }).ok, false)
  assert.equal(api.review('claude', { target: 'knowledge', id: rec.id, decision: 'restore', evidence: 'x' }).ok, false)
})

test('a record’s usage counts show in the review desk', () => {
  const rec = kb.add({ project: 'tech', question: 'Где стенд?', answer: 'В /root', provenance: 'user-explicit' })
  usage.record({ taskRef: 't1', principal: 'codex', target: 'knowledge', id: rec.id, event: 'offered' })
  usage.record({ taskRef: 't1', principal: 'codex', target: 'knowledge', id: rec.id, event: 'succeeded' })
  assert.deepEqual(owner.read({ target: 'knowledge', id: rec.id }).record.usage, { offered: 1, succeeded: 1, failed: 0 })
})

test('archive is armed only when the answer named the record itself, not just its number (codex audit)', async () => {
  const rec = kb.add({ project: 'jarvis', question: 'метка Орион', answer: 'Орион: контрольное слово малахит', provenance: 'user-explicit' })
  const proposal = prepareMemoryDecision(owner, { target: 'knowledge', id: rec.id, decision: 'archive', evidence: 'голос' })
  const pending = createPending({ now: () => clock })
  assert.equal(offerMemoryDecision(pending, proposal, `${proposal.readBack}. Да?`, readBack), false)
  assert.equal(offerMemoryDecision(pending, proposal, `${proposal.readBack}: «${proposal.subject}». Отправить в архив?`, readBack), true)
})
