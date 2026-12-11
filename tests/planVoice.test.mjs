import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlanVoice } from '../bridge/planVoice.mjs'

const NODES = [{ goal: 'Собрать риски' }, { goal: 'Свести в текст' }]
function fixture(over = {}, options = {}) {
  const calls = []
  let t = 1_000_000
  const answers = { 'POST /api/plans/voice-offer': { ok: true, status: 200, body: { id: 'p-1', token: 'tok', expiresAt: new Date(t + 600_000).toISOString(), nodes: NODES } },
    'POST /api/plans/voice-decision': { ok: true, status: 200, body: { graph: { id: 'g-1' } } },
    'GET /api/graphs/g-1': { ok: true, status: 200, body: { status: 'running', nodes: [{ goal: 'Собрать риски', state: 'running' }] } },
    ...over }
  const call = async (m, p, b) => { calls.push([m, p, b]); const a = answers[`${m} ${p}`] ?? { ok: true, status: 200, body: {} }; return Array.isArray(a) ? a.shift() : a }
  const voice = createPlanVoice({ call, allowed: true, now: () => t, random: () => 47, ...options })
  return { voice, calls, advance: (ms) => { t += ms } }
}
const decisions = (f) => f.calls.filter(c => c[1].endsWith('voice-decision'))

test('a plan starts only with the phrase AND the number from the offer; once', async () => {
  const f = fixture()
  const o = await f.voice.present()
  assert.match(o.say, /План из 2 шагов/)
  assert.match(o.say, /«запускай план» и номер 47/)
  assert.match((await f.voice.handle('запускай план')).say, /Назовите номер/)
  assert.equal(decisions(f).length, 0)
  assert.match((await f.voice.handle('запускай план 47')).say, /План запущен/)
  assert.deepEqual(decisions(f)[0], ['POST', '/api/plans/voice-decision', { id: 'p-1', token: 'tok', decision: 'approve' }])
  assert.match((await f.voice.handle('запускай план 47')).say, /нет плана/)
  assert.equal(decisions(f).length, 1)
  assert.equal(f.voice.tracked(), 'g-1')
})

test('the number can be said in words; a wrong one never starts; three wrong close the offer', async () => {
  const f = fixture()
  await f.voice.present()
  assert.match((await f.voice.handle('запускай план номер сорок восемь')).say, /не совпал/)
  assert.match((await f.voice.handle('запускай план 74')).say, /не совпал/)
  assert.match((await f.voice.handle('запусти план пятьдесят')).say, /три раза/)
  assert.match((await f.voice.handle('запускай план 47')).say, /нет плана/)
  assert.equal(decisions(f).length, 0)
  const g = fixture(); await g.voice.present()
  assert.match((await g.voice.handle('Джарвис, запускай план сорок семь!')).say, /План запущен/)
})

test('a bare yes, a TV phrase and unrelated speech never start a plan', async () => {
  const f = fixture()
  await f.voice.present()
  assert.match((await f.voice.handle('да')).say, /запускай план/)
  assert.equal(await f.voice.handle('сегодня хорошая погода'), null)
  assert.equal(decisions(f).length, 0)
})

test('refusal, expiry, foreign sites and hub failures are safe', async () => {
  const f = fixture()
  await f.voice.present()
  assert.match((await f.voice.handle('не запускай')).say, /отменён/)
  assert.equal(f.calls.at(-1)[2].decision, 'reject')
  const g = fixture(); await g.voice.present(); g.advance(11 * 60_000)
  assert.match((await g.voice.handle('запускай план 47')).say, /нет плана/)
  const other = createPlanVoice({ call: async () => { throw new Error('no') }, allowed: false })
  assert.equal(await other.present(), null); assert.equal(await other.handle('запускай план 47'), null)
  const h = fixture({ 'POST /api/plans/voice-decision': { ok: false, status: 409, body: { reason: 'expired' } } })
  await h.voice.present()
  assert.match((await h.voice.handle('запускай план 47')).say, /устарело/)
  assert.match((await h.voice.handle('запускай план 47')).say, /нет плана/)
})

test('status, pause, resume, cancel, urgent act on the followed graph only', async () => {
  const f = fixture()
  assert.equal(await f.voice.handle('как дела с планом'), null)
  f.voice.follow('g-1')
  assert.match((await f.voice.handle('как дела с планом')).say, /Идёт выполнение/)
  for (const [phrase, action] of [['приостанови', 'pause'], ['продолжай план', 'resume'], ['останови план', 'cancel'], ['сделай срочно', 'urgent']]) {
    await f.voice.handle(phrase)
    assert.equal(f.calls.at(-1)[1], `/api/graphs/g-1/${action}`)
  }
})

test('missing and ambiguous offers are told plainly', async () => {
  assert.match((await fixture({ 'POST /api/plans/voice-offer': { ok: true, status: 200, body: { reason: 'missing' } } }).voice.present()).say, /нет плана/)
  assert.match((await fixture({ 'POST /api/plans/voice-offer': { ok: true, status: 200, body: { reason: 'ambiguous' } } }).voice.present()).say, /несколько/)
})

test('the owner can ask to hear the checked plan again; each time a fresh number and token', async () => {
  let n = 40
  const f = fixture({}, { random: () => ++n })
  assert.match((await f.voice.handle('покажи план')).say, /номер 41/)
  assert.match((await f.voice.handle('озвучь план')).say, /номер 42/)
  assert.match((await f.voice.handle('запускай план 41')).say, /не совпал/) // the old number is dead
  assert.match((await f.voice.handle('запускай план 42')).say, /План запущен/)
})

test('a lost answer keeps the offer: repeating the phrase is safe (hub replay) and never starts twice', async () => {
  const f = fixture({ 'POST /api/plans/voice-decision': [{ ok: false, status: 0, error: 'timeout' }, { ok: true, status: 200, body: { graph: { id: 'g-1' }, replay: true } }] })
  await f.voice.present()
  assert.match((await f.voice.handle('запускай план 47')).say, /Связь прервалась/)
  assert.match((await f.voice.handle('запускай план 47')).say, /уже запущен/)
  assert.match((await f.voice.handle('запускай план 47')).say, /нет плана/)
})

test('a bare no with a mail question also open asks which one; an explicit plan refusal acts', async () => {
  const f = fixture({}, { otherOffer: () => true })
  await f.voice.present()
  assert.match((await f.voice.handle('нет')).say, /два вопроса/)
  assert.equal(decisions(f).length, 0)
  assert.match((await f.voice.handle('не запускай план')).say, /отменён/)
})

test('questions are not commands; a bare yes stays with the mail approval; stop never hits the wrong plan', async () => {
  const f = fixture()
  await f.voice.present()
  assert.equal(await f.voice.handle('запускаем план 47?'), null)
  assert.equal(await f.voice.handle('отмени?'), null)
  assert.equal(f.voice.wants('запускай план?'), false)
  const mail = fixture({}, { otherOffer: () => true })
  await mail.voice.present()
  assert.equal(mail.voice.wants('да'), false)
  const both = fixture(); await both.voice.present(); both.voice.follow('g-1')
  assert.match((await both.voice.handle('останови план')).say, /ожидающий запуска или уже идущий/)
  assert.equal(both.calls.filter(c => c[1].endsWith('/cancel') || c[1].endsWith('voice-decision')).length, 0)
  await both.voice.handle('останови выполнение запущенного плана')
  assert.equal(both.calls.at(-1)[1], '/api/graphs/g-1/cancel')
})

test('guessing is limited across offers; a fresh offer does not reset the tries; the lock ends', async () => {
  const f = fixture({ 'POST /api/plans/voice-offer': { ok: true, status: 200, body: { id: 'p-1', token: 'tok', expiresAt: new Date(1_000_000 + 3_600_000).toISOString(), nodes: NODES } } })
  for (let i = 0; i < 4; i++) { await f.voice.present(); assert.match((await f.voice.handle('запускай план 10')).say, /не совпал/) }
  await f.voice.present()
  assert.match((await f.voice.handle('запускай план 11')).say, /заблокирован на десять минут/)
  assert.match((await f.voice.present()).say, /временно заблокирован/)
  assert.equal(decisions(f).length, 0)
  f.advance(11 * 60_000)
  assert.match((await f.voice.present()).say, /номер 47/)
  assert.match((await f.voice.handle('запускай план 47')).say, /План запущен/)
})

test('a late failure of an old decision cannot bring back a replaced offer', async () => {
  let n = 40
  let release
  const hold = new Promise(resolve => { release = resolve })
  const calls = []
  const v = createPlanVoice({ allowed: true, now: () => 1_000_000, random: () => ++n, call: async (m, p) => {
    calls.push(p)
    if (p.endsWith('voice-offer')) return { ok: true, status: 200, body: { id: 'p-1', token: 'tok' + n, expiresAt: new Date(1_600_000).toISOString(), nodes: NODES } }
    await hold
    return { ok: false, status: 500 }
  } })
  await v.present()
  const late = v.handle('запускай план 41')
  await v.present() // the owner asked again meanwhile: number 42
  release()
  assert.match((await late).say, /42/)
  assert.match((await v.handle('запускай план 41')).say, /не совпал/)
})

test('full-width question mark and decimal-looking numbers are not commands', async () => {
  const f = fixture()
  await f.voice.present()
  assert.equal(await f.voice.handle('запускаем план 47？'), null)
  assert.equal(await f.voice.handle('запускаем план 47?'), null)
  assert.match((await f.voice.handle('запускай план 4,7')).say, /Назовите номер/)
})

test('a bare no goes to the mail question when one is open', async () => {
  const f = fixture({}, { otherOffer: () => true })
  await f.voice.present()
  assert.equal(f.voice.wants('нет'), false)
  assert.equal(f.voice.wants('не запускай план'), true)
})

test('the offer says plainly when independent verification is unavailable for some steps', async () => {
  const f = fixture({ 'POST /api/plans/voice-offer': { ok: true, status: 200, body: { id: 'p-1', token: 'tok', expiresAt: new Date(1_600_000).toISOString(), nodes: NODES, unverifiable: { count: 1, ids: ['a'] } } } })
  const say = (await f.voice.present()).say
  assert.match(say, /проверка результатов для 1 шага сейчас недоступна: они будут выполнены без неё/)
  assert.doesNotMatch((await fixture().voice.present()).say, /недоступна/)
})
