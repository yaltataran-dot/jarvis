import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkflows } from '../workflows.mjs'

/**
 * Owner TZ 06.12.2026: an approval to send binds to the draft id, its revision, recipient, subject, text and
 * attachments; any change after it voids it. Nothing is ever sent here: invoke is a fake that records calls.
 */
const tool = { id: 'gmail.send_email', aliases: ['gmail.send_email'], effect: 'send', permission: 'confirmation-required',
  grant: { mailSent: true }, policy: 'p1', app: 'gmail' }
function stand() {
  const state = { jobs: [] }
  const calls = []
  const wf = createWorkflows({
    state, save() {}, spawnResearch() {},
    inventory: async () => [{ id: 'codex', status: 'ready', underCap: true, queued: 0, tools: [tool] }],
    invoke: async (_agent, call) => {
      if (!call.beforeCall()) return { unavailable: true }
      calls.push(call.args)
      return { ok: true, text: `gmail-${calls.length}` }
    },
  })
  const settle = async () => { await wf.tick(); await new Promise((r) => setTimeout(r, 20)) }
  const letter = (body = 'Текст письма') => wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'test@example.invalid', subject: 'Проверка', body } }])
  return { state, calls, wf, settle, letter }
}

test('a spoken approval with the token of the letter heard sends exactly that letter, once', async () => {
  const s = stand()
  const job = s.letter()
  await s.settle()
  assert.equal(job.status, 'waiting-confirmation')
  const offer = s.wf.voiceOffer()
  assert.match(offer.fingerprint, /^[0-9a-f]{64}$/)
  assert.deepEqual(s.wf.voiceDecision({ id: offer.id, token: offer.token, decision: 'approve' }), { id: job.id })
  await s.settle()
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].payload.body.content, 'Текст письма')
  assert.equal(job.status, 'done')
  // Replaying the same approval does nothing.
  assert.equal(s.wf.voiceDecision({ id: offer.id, token: offer.token, decision: 'approve' }).reason, 'changed')
})

test('a letter changed before the approval: the old token no longer approves it', async () => {
  const s = stand()
  const job = s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  job.workflow.confirmation.args.payload.body.content = 'Другой текст'
  assert.equal(s.wf.voiceDecision({ id: offer.id, token: offer.token, decision: 'approve' }).reason, 'changed')
  await s.settle()
  assert.equal(s.calls.length, 0)
})

for (const [what, change] of [
  ['recipient', (a) => { a.to = 'other@example.invalid' }],
  ['subject', (a) => { a.subject = 'Другая тема' }],
  ['text', (a) => { a.payload.body.content = 'Подменённый текст' }],
  ['attachments', (a) => { a.attachments = [{ name: 'x.pdf' }] }],
]) {
  test(`a letter changed after the approval (${what}) is not sent; the approval is void`, async () => {
    const s = stand()
    const job = s.letter()
    await s.settle()
    const offer = s.wf.voiceOffer()
    assert.ok(s.wf.sendPending(undefined, { id: offer.id, token: offer.token }).id)
    change(job.workflow.confirmation.args)
    await s.settle()
    assert.equal(s.calls.length, 0)
    assert.equal(job.status, 'waiting-confirmation')
    assert.equal(job.workflow.confirmation.approved, false)
    assert.match(job.note, /аннулировано/)
  })
}

test('a renewed draft has a new revision: the approval for the old one does not carry over', async () => {
  const s = stand()
  const job = s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  job.workflow.confirmation.until = Date.now() - 1
  const renewed = s.wf.voiceOffer(true, 'send')
  assert.equal(renewed.revision, 1)
  assert.notEqual(renewed.token, offer.token)
  assert.equal(s.wf.sendPending(undefined, { id: offer.id, token: offer.token }).reason, 'changed')
  assert.equal(s.calls.length, 0)
})

test('«Отправь письмо» about another letter than the one heard sends nothing', async () => {
  const s = stand()
  s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  assert.equal(s.wf.sendPending(undefined, { id: 'j-other', token: offer.token }).reason, 'changed')
  assert.equal(s.wf.sendPending(undefined, { id: offer.id, token: 'f'.repeat(64) }).reason, 'changed')
  await s.settle()
  assert.equal(s.calls.length, 0)
})

test('the owner’s direct «Отправь письмо» (send-now policy) still sends at once, bound to the frozen letter', async () => {
  const s = stand()
  const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'test@example.invalid', subject: 'Сразу', body: 'Отправить сейчас' } }], { sendNow: true })
  await s.settle()
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].subject, 'Сразу')
  assert.equal(job.status, 'done')
})

test('an approval without a fingerprint (legacy) is not trusted; a voided approval moves the revision on (codex audit)', async () => {
  const s = stand()
  const job = s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  job.workflow.confirmation.approved = true
  job.status = 'queued'
  await s.settle()
  assert.equal(s.calls.length, 0)
  assert.equal(job.workflow.confirmation.revision, 1)
  // The token heard before is dead even though the letter itself is unchanged.
  assert.equal(s.wf.sendPending(undefined, { id: offer.id, token: offer.token }).reason, 'changed')
})

// Owner TZ 07.12.2026 §4: a file or a copy the connector path cannot carry is never dropped silently.
for (const [what, extra, said] of [
  ['an attachment', { attachments: [{ name: 'tz.md', content: 'x' }] }, /Вложения .* не поддерживаются: письмо не отправлено/],
  ['a file', { file: '/tmp/x.pdf' }, /Вложения/],
  ['a copy', { cc: 'boss@example.invalid' }, /Копии .* не поддерживаются/],
]) {
  test(`a letter with ${what} is not sent without it, and the owner is told why`, async () => {
    const s = stand()
    const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
      args: { to: 'test@example.invalid', subject: 'С файлом', body: 'Текст', ...extra } }], { sendNow: true })
    await s.settle()
    assert.equal(s.calls.length, 0, 'nothing reached Gmail')
    assert.notEqual(job.status, 'done')
    assert.match(JSON.stringify(job), said)
  })
}
test('an empty attachments list is not a file: the letter goes as before', async () => {
  const s = stand()
  const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'test@example.invalid', subject: 'Без файла', body: 'Текст', attachments: [] } }], { sendNow: true })
  await s.settle()
  assert.equal(s.calls.length, 1)
  assert.equal(job.status, 'done')
})
