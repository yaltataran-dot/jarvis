import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createLifecycle, setState as changeState } from '../jobLifecycle.mjs'
import { createWorkflows } from '../workflows.mjs'

/**
 * Owner TZ 06.12.2026: an approval to send binds to the draft id, its revision, recipient, subject, text and
 * attachments; any change after it voids it. Nothing is ever sent here: invoke is a fake that records calls.
 */
const tool = { id: 'gmail.send_email', aliases: ['gmail.send_email'], effect: 'send', permission: 'confirmation-required',
  grant: { mailSent: true }, policy: 'p1', app: 'gmail' }
function stand(t) {
  const data = mkdtempSync(join('tests', 'mail-binding-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const state = { jobs: [] }
  const calls = []
  const lifecycle = createLifecycle(data)
  const setState = (job, status, ctx) => changeState(job, status, { ...ctx, lifecycle })
  const wf = createWorkflows({
    setState, initializeJob: job => setState(job, 'queued', { initial: 'created', reason: 'enqueued' }),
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
  return { state, calls, wf, settle, letter, setState }
}

test('a spoken approval with the token of the letter heard sends exactly that letter, once', async (t) => {
  const s = stand(t)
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

test('a letter changed before the approval: the old token no longer approves it', async (t) => {
  const s = stand(t)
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
  ['a copy added', (a) => { a.cc = 'other@example.invalid' }],
  ['a hidden copy added', (a) => { a.bcc = 'other@example.invalid' }],
]) {
  test(`a letter changed after the approval (${what}) is not sent; the approval is void`, async (t) => {
    const s = stand(t)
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

test('a renewed draft has a new revision: the approval for the old one does not carry over', async (t) => {
  const s = stand(t)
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

test('«Отправь письмо» about another letter than the one heard sends nothing', async (t) => {
  const s = stand(t)
  s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  assert.equal(s.wf.sendPending(undefined, { id: 'j-other', token: offer.token }).reason, 'changed')
  assert.equal(s.wf.sendPending(undefined, { id: offer.id, token: 'f'.repeat(64) }).reason, 'changed')
  await s.settle()
  assert.equal(s.calls.length, 0)
})

test('the owner’s direct «Отправь письмо» (send-now policy) still sends at once, bound to the frozen letter', async (t) => {
  const s = stand(t)
  const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'test@example.invalid', subject: 'Сразу', body: 'Отправить сейчас' } }], { sendNow: true })
  await s.settle()
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].subject, 'Сразу')
  assert.equal(job.status, 'done')
})

test('an approval without a fingerprint (legacy) is not trusted; a voided approval moves the revision on (codex audit)', async (t) => {
  const s = stand(t)
  const job = s.letter()
  await s.settle()
  const offer = s.wf.voiceOffer()
  job.workflow.confirmation.approved = true
  assert.equal(s.setState(job, 'queued', { reason: 'approved', actor: 'owner' }), true)
  await s.settle()
  assert.equal(s.calls.length, 0)
  assert.equal(job.workflow.confirmation.revision, 1)
  // The token heard before is dead even though the letter itself is unchanged.
  assert.equal(s.wf.sendPending(undefined, { id: offer.id, token: offer.token }).reason, 'changed')
})

// Owner TZ 07.12.2026: a file given in any other form than the hub's own references is refused, never dropped silently;
// without a file store (this stand) any attachment is refused too. The real files are tested in mailAttachments.test.mjs.
for (const [what, extra, said] of [
  ['an attachment while files are unavailable', { attachments: [{ name: 'tz.md', content: 'x' }] }, /Вложения сейчас недоступны: письмо не отправлено/],
  ['a file under another key', { file: '/tmp/x.pdf' }, /Вложение передано в неверном виде: письмо не отправлено/],
  ['files under another key', { files: ['x.pdf'] }, /Вложение передано в неверном виде/],
  ['a copy with a bad address', { cc: 'boss@' }, /некорректный адрес: письмо не отправлено/],
]) {
  test(`a letter with ${what} is refused at once, and the owner is told why`, async (t) => {
    const s = stand(t)
    assert.throws(() => s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
      args: { to: 'test@example.invalid', subject: 'С файлом', body: 'Текст', ...extra } }], { sendNow: true }), said)
    await s.settle()
    assert.equal(s.calls.length, 0, 'nothing reached Gmail')
    assert.equal(s.state.jobs.length, 0)
  })
}
test('an empty attachments list is not a file: the letter goes as before', async (t) => {
  const s = stand(t)
  const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'test@example.invalid', subject: 'Без файла', body: 'Текст', attachments: [] } }], { sendNow: true })
  await s.settle()
  assert.equal(s.calls.length, 1)
  assert.equal(job.status, 'done')
})
