import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { connectorPayload } from '../agents/connectorRpc.mjs'
import { createLifecycle, setState as changeState } from '../jobLifecycle.mjs'
import { createWorkflows } from '../workflows.mjs'
import { attachmentsMatch, createMailFiles, recipientsOf, sentAttachments } from '../mailFiles.mjs'

/**
 * Owner TZ 07.12.2026, item 4: letters with files, cc and bcc. Nothing is ever sent here: invoke is a fake that
 * records what Gmail would get, and answers like Gmail (optionally with the sent structure).
 */
const tool = { id: 'gmail.send_email', aliases: ['gmail.send_email'], effect: 'send', permission: 'confirmation-required',
  grant: { mailSent: true }, policy: 'p1', app: 'gmail' }
const b64 = (t) => Buffer.from(t).toString('base64')
function stand(t, { reply, save = () => {} } = {}) {
  const data = mkdtempSync(join('tests', 'mailfiles-'))
  t.after(() => rmSync(data, { recursive: true, force: true }))
  const dir = join(data, 'attachments')
  mkdirSync(dir)
  const state = { jobs: [] }
  const calls = []
  const lifecycle = createLifecycle(data)
  const setState = (job, status, ctx) => changeState(job, status, { ...ctx, lifecycle })
  const wf = createWorkflows({
    setState, initializeJob: job => setState(job, 'queued', { initial: 'created', reason: 'enqueued' }),
    state, save, spawnResearch() {}, files: createMailFiles(dir),
    inventory: async () => [{ id: 'codex', status: 'ready', underCap: true, queued: 0, tools: [tool] }],
    invoke: async (_agent, call) => {
      if (!call.beforeCall()) return { unavailable: true }
      calls.push(call.args)
      return { ok: true, text: `gmail-${calls.length}`, sentPayload: reply ? reply(call.args) : undefined }
    },
  })
  const settle = async () => { await wf.tick(); await new Promise((r) => setTimeout(r, 20)) }
  const send = (extra, subject = 'С вложением') => wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'owner@example.invalid', subject, body: 'Текст письма', ...extra } }], { sendNow: true })
  return { dir, state, calls, wf, settle, send }
}
const report = { filename: 'otchet.md', mime_type: 'text/markdown', base64: b64('# Отчёт\nстрока') }
// what Gmail reports back: the parts it got, each with its decoded size
const echo = (args) => ({ mime_type: 'multipart/mixed', parts: args.payload.parts.map((p) => p.filename
  ? { filename: p.filename, body: { size: Buffer.from(p.body.base64_url_content, 'base64url').length } } : { mime_type: p.mime_type }) })

test('a letter with a file, cc and bcc reaches Gmail as one multipart letter, the file byte for byte', async (t) => {
  const s = stand(t, { reply: echo })
  const job = s.send({ attachments: [report], cc: 'a@example.invalid; B@example.invalid', bcc: ['c@example.invalid'] })
  await s.settle()
  assert.equal(s.calls.length, 1)
  const sent = s.calls[0]
  assert.equal(sent.cc, 'a@example.invalid, B@example.invalid')
  assert.equal(sent.bcc, 'c@example.invalid')
  assert.equal(sent.attachments, undefined, 'the hub reference never goes to Gmail')
  assert.equal(sent.payload.mime_type, 'multipart/mixed')
  assert.deepEqual(sent.payload.parts[0], { mime_type: 'text/plain', body: { content: 'Текст письма' } })
  assert.equal(sent.payload.parts[1].filename, 'otchet.md')
  assert.equal(sent.payload.parts[1].content_disposition, 'attachment')
  assert.equal(Buffer.from(sent.payload.parts[1].body.base64_url_content, 'base64url').toString(), '# Отчёт\nстрока')
  assert.deepEqual(sent.response_fields, ['id', 'label_ids', 'payload'])
  assert.equal(job.status, 'done')
  assert.match(job.items[0].summary, /Вложения \(1\) Gmail подтвердил: имена и размеры совпадают\. Копии: 3\./)
  // the job state keeps only the reference, never the bytes
  assert.doesNotMatch(JSON.stringify(s.state), new RegExp(report.base64.slice(0, 12)))
  assert.equal(readdirSync(s.dir).length, 1)
})

test('a file changed after the approval: nothing is sent and the owner is told', async (t) => {
  const s = stand(t)
  s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'owner@example.invalid', subject: 'Файл', body: 'Текст', attachments: [report] } }])
  await s.settle()
  const job = s.state.jobs[0]
  assert.equal(job.status, 'waiting-confirmation')
  const offer = s.wf.voiceOffer()
  writeFileSync(join(s.dir, readdirSync(s.dir)[0]), 'подменённые байты')
  assert.ok(s.wf.sendPending(undefined, { id: offer.id, token: offer.token }).id)
  await s.settle()
  assert.equal(s.calls.length, 0, 'nothing reached Gmail')
  assert.notEqual(job.status, 'done')
  assert.match(job.note, /изменилось или пропало после разрешения: письмо не отправлено/)
})

test('Gmail reporting another set of files is said plainly, not hidden', async (t) => {
  const s = stand(t, { reply: () => ({ parts: [{ mime_type: 'text/plain' }] }) })
  const job = s.send({ attachments: [report] })
  await s.settle()
  assert.equal(job.status, 'done')
  assert.match(job.items[0].summary, /Gmail сообщает другой состав вложений/)
  const quiet = stand(t)
  const j2 = quiet.send({ attachments: [report] })
  await quiet.settle()
  assert.match(j2.items[0].summary, /состав Gmail не вернул/)
})

test('the same text with another file is another letter, not «already sent»', async (t) => {
  const s = stand(t)
  s.send({ attachments: [report] })
  await s.settle()
  const other = s.send({ attachments: [{ ...report, base64: b64('другой файл') }] })
  await s.settle()
  assert.equal(s.calls.length, 2)
  assert.equal(other.status, 'done')
  const same = s.send({ attachments: [report] })
  assert.equal(same.existing ?? same.id, s.state.jobs[0].id, 'the very same letter is not sent twice')
  await s.settle()
  assert.equal(s.calls.length, 2)
})

test('the preview names copies and files by name and size, without their bytes', async (t) => {
  const s = stand(t)
  const job = s.wf.create('письмо', [{ id: 'm', tool: 'gmail.send', effect: 'send',
    args: { to: 'owner@example.invalid', subject: 'Файл', body: 'Текст', cc: 'a@example.invalid', attachments: [report] } }])
  await s.settle()
  const p = s.wf.preview(job.id)
  assert.equal(p.cc, 'a@example.invalid')
  assert.deepEqual(p.attachments, [{ filename: 'otchet.md', size: Buffer.from(report.base64, 'base64').length }])
})

for (const [what, extra, said] of [
  ['six files', { attachments: Array.from({ length: 6 }, (_, i) => ({ ...report, filename: `f${i}.md` })) }, /от одного до 5 файлов/],
  ['a file over 8 MB', { attachments: [{ ...report, base64: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') }] }, /больше 8 МБ/],
  ['two files with one name', { attachments: [report, { ...report, base64: b64('x') }] }, /одним именем/],
  ['a path as the file name', { attachments: [{ ...report, filename: '../../etc/passwd.txt' }] }, /Некорректное имя вложения/],
  ['an empty file', { attachments: [{ ...report, base64: '' }] }, /пустое/],
  ['a reference the hub does not hold', { attachments: [{ filename: 'x.md', mime_type: 'text/plain', sha256: 'a'.repeat(64), size: 3 }] }, /не найдено/],
  ['more than 20 copies', { cc: Array.from({ length: 21 }, (_, i) => `c${i}@example.invalid`) }, /больше 20 адресов/],
  ['a copy taken from another step', { cc: { $result: 'x' } }, /Ссылка должна указывать|текстом/],
]) {
  test(`a letter with ${what} is refused with the reason; nothing is sent`, async (t) => {
    const s = stand(t)
    let error
    try {
      s.send(extra)
      await s.settle()
    } catch (e) { error = e }
    const job = s.state.jobs[0]
    assert.match(error?.message ?? job?.note ?? '', said)
    assert.equal(s.calls.length, 0)
  })
}

test('copies: domain case is normalized, local case is kept, duplicates are removed', () => {
  assert.deepEqual(recipientsOf('A@X.RU, A@x.ru; a@x.ru;b@x.ru'), ['A@x.ru', 'a@x.ru', 'b@x.ru'])
  assert.deepEqual(recipientsOf(undefined), [])
  assert.throws(() => recipientsOf('a@x.ru, нет-адреса'), /некорректный адрес/)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments({ parts: [{ filename: 'a.md', body: { size: 3 } }] })), true)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments({ parts: [{ filename: 'a.md', body: { size: 4 } }] })), false)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments(null)), null)
})

test('the sent letter read back from Gmail proves the file: name and size (shape seen live 07.12.2026)', () => {
  const readBack = { content: [{ type: 'text', text: JSON.stringify({ id: '0000000000000001', label_ids: ['SENT'], payload: { mime_type: 'multipart/mixed', filename: '', body: { size: 0 },
    parts: [{ mime_type: 'text/plain', filename: '', body: { size: 169 } }, { mime_type: 'text/markdown', filename: 'rassmotrenie-22-zapisey.md', body: { size: 10256, attachment_id: 'x' } }] } }) }] }
  const sent = sentAttachments(connectorPayload(readBack))
  assert.deepEqual(sent, [{ filename: 'rassmotrenie-22-zapisey.md', size: 10256 }])
  assert.equal(attachmentsMatch([{ filename: 'rassmotrenie-22-zapisey.md', size: 10256 }], sent), true)
  assert.equal(attachmentsMatch([{ filename: 'rassmotrenie-22-zapisey.md', size: 10255 }], sent), false)
  assert.equal(connectorPayload({ isError: true, content: [] }), null)
})

test('Gmail receives only approved fields and rebuilt MIME parts', (t) => {
  const files = createMailFiles(stand(t).dir)
  const [file] = files.store([report])
  const fields = { to: 'owner@example.invalid', cc: 'a@example.invalid', bcc: 'b@example.invalid',
    subject: 'Test', response_fields: ['id', 'label_ids', 'payload'] }
  const args = { ...fields, thread_id: 'other', from: 'other@example.invalid',
    payload: { mime_type: 'text/html', filename: 'extra.md', parts: [{ filename: 'extra.md' }],
      body: { content: 'Text', base64_url_content: 'extra' } } }
  const body = { mime_type: 'text/plain', body: { content: 'Text' } }
  assert.deepEqual(files.wire(args), { ...fields, payload: body })
  assert.deepEqual(files.wire({ ...args, attachments: [file] }), { ...fields,
    payload: { mime_type: 'multipart/mixed', parts: [body, { mime_type: report.mime_type, filename: report.filename,
      content_disposition: 'attachment', body: { base64_url_content: Buffer.from(report.base64, 'base64').toString('base64url') } }] } })
})

test('a workflow with two mail steps is refused before saving jobs or files', (t) => {
  const s = stand(t, { save() { assert.fail('a rejected workflow must not be saved') } })
  const second = { ...report, filename: 'second.md', base64: b64('second attachment') }
  const steps = [report, second].map((file, i) => ({
    id: `m${i}`, tool: 'gmail.send', effect: 'send',
    args: { to: 'owner@example.invalid', subject: `Письмо ${i}`, body: 'Текст', attachments: [file] },
  }))
  assert.throws(() => s.wf.create('два письма', steps),
    { message: 'В одном поручении можно отправить только одно письмо: письмо не отправлено.' })
  assert.deepEqual(s.state.jobs, [])
  assert.deepEqual(readdirSync(s.dir), [])
})

test('a mail step saves only approved fields and attachment references', (t) => {
  const s = stand(t)
  const hidden = b64('unexpected payload bytes')
  const copies = { cc: 'a@example.invalid', bcc: 'b@example.invalid' }
  const job = s.send({ ...copies, attachments: [report], from: 'other@example.invalid', thread_id: 'other',
    response_fields: ['payload'], payload: { parts: [{ body: { base64_url_content: hidden } }] } })
  const { attachments } = job.workflow.steps[0].args
  assert.equal(attachments.length, 1)
  assert.match(attachments[0].sha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(job.workflow.steps[0].args, {
    to: 'owner@example.invalid', subject: 'С вложением', body: 'Текст письма', ...copies,
    attachments: [{ filename: report.filename, mime_type: report.mime_type, sha256: attachments[0].sha256,
      size: Buffer.from(report.base64, 'base64').length }],
  })
  assert.ok(!JSON.stringify(s.state).includes(hidden))
  assert.ok(!JSON.stringify(s.state).includes('base64'))
  assert.equal(readdirSync(s.dir).length, 1)
})

test('a rejected attachment list leaves no new files on disk', (t) => {
  const { dir } = stand(t)
  const files = createMailFiles(dir)
  for (const [invalid, error] of [
    [[report, { ...report, filename: 'bad/name.md' }], /имя вложения/],
    [[report, { ...report, filename: 'other.md', mime_type: 'bad' }], /тип вложения/],
    [[report, { ...report, filename: 'OTCHET.MD' }], /одним именем/],
    [[report, ...[5, 6].map(mb => ({ ...report, filename: `f${mb}.md`,
      base64: Buffer.alloc(mb * 1024 * 1024).toString('base64') }))], /вместе больше 10 МБ/],
  ]) {
    assert.throws(() => files.store(invalid), error)
    assert.deepEqual(readdirSync(dir), [])
  }
  const sha256 = 'a'.repeat(64)
  writeFileSync(join(dir, `${sha256}.bin`), Buffer.alloc(8 * 1024 * 1024 + 1))
  assert.throws(() => files.store([report, { filename: 'big.md', mime_type: 'text/plain', sha256, size: 1 }]), /больше 8 МБ/)
  assert.deepEqual(readdirSync(dir), [`${sha256}.bin`])
})

test('attachment order does not change the letter, but MIME type does', async (t) => {
  const s = stand(t)
  const other = { ...report, filename: 'other.md' }
  const first = s.send({ attachments: [report, other] })
  await s.settle()
  assert.equal(first.status, 'done')
  assert.equal(s.send({ attachments: [other, report] }).id, first.id)
  const changed = s.send({ attachments: [other, { ...report, mime_type: 'text/plain' }] })
  await s.settle()
  assert.notEqual(changed.id, first.id)
  assert.equal(changed.status, 'done')
  assert.equal(s.calls.length, 2)
})

test('To and copies reject dotted local-part and hyphenated domain-label errors', async (t) => {
  for (const address of ['.a@example.invalid', 'a.@example.invalid', 'a..b@example.invalid',
    'a@-example.invalid', 'a@example-.invalid', 'a@example.-invalid', 'a@example.invalid-']) {
    assert.throws(() => recipientsOf(address), /некорректный адрес/)
    const s = stand(t)
    const job = s.send({ to: address })
    await s.settle()
    assert.equal(s.calls.length, 0)
    assert.match(job.note, /один адрес/)
  }
})

test('attachment verification requires every size and rejects extra files or duplicate names', () => {
  const file = { filename: 'a.md', size: 3 }
  const missingSize = sentAttachments({ parts: [{ filename: file.filename, body: {} }] })
  assert.equal(attachmentsMatch([file], missingSize), null)
  assert.equal(attachmentsMatch([file], [{ ...file, size: Infinity }]), null)
  assert.equal(attachmentsMatch([file], [...missingSize, { filename: 'extra.md', size: 1 }]), false)
  assert.equal(attachmentsMatch([file, { filename: 'b.md', size: 1 }], [file, file]), false)
})

test('a sent payload must belong to the message identified by the SENT receipt', () => {
  const receipt = '0000000000000001'
  const unrelated = { id: '0000000000000002', payload: { filename: 'wrong.md' } }
  const payload = { filename: 'right.md' }
  assert.equal(connectorPayload({ structuredContent: unrelated }, receipt), null)
  assert.equal(connectorPayload({ structuredContent: { payload } }, receipt), null)
  assert.deepEqual(connectorPayload({ structuredContent: unrelated,
    content: [{ type: 'text', text: JSON.stringify({ data: { id: receipt, payload } }) }] }, receipt), payload)
})

test('a letter sent before the key format changed is still recognized: the repeat is not sent', async (t) => {
  const s = stand(t)
  const first = s.send({ attachments: [report] })
  await s.settle()
  assert.equal(first.status, 'done')
  first.workflow.completedMail.extras = '["old-format"]'
  const again = s.send({ attachments: [report] })
  await s.settle()
  assert.equal(again.id, first.id)
  assert.equal(s.calls.length, 1, 'sent once only')
})
