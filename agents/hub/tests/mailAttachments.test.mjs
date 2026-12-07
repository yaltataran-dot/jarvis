import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkflows } from '../workflows.mjs'
import { attachmentsMatch, createMailFiles, recipientsOf, sentAttachments } from '../mailFiles.mjs'

/**
 * Owner TZ 07.12.2026, item 4: letters with files, cc and bcc. Nothing is ever sent here: invoke is a fake that
 * records what Gmail would get, and answers like Gmail (optionally with the sent structure).
 */
const tool = { id: 'gmail.send_email', aliases: ['gmail.send_email'], effect: 'send', permission: 'confirmation-required',
  grant: { mailSent: true }, policy: 'p1', app: 'gmail' }
const b64 = (t) => Buffer.from(t).toString('base64')
function stand({ reply } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mailfiles-'))
  const state = { jobs: [] }
  const calls = []
  const wf = createWorkflows({
    state, save() {}, spawnResearch() {}, files: createMailFiles(dir),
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

test('a letter with a file, cc and bcc reaches Gmail as one multipart letter, the file byte for byte', async () => {
  const s = stand({ reply: echo })
  const job = s.send({ attachments: [report], cc: 'a@example.invalid; B@example.invalid', bcc: ['c@example.invalid'] })
  await s.settle()
  assert.equal(s.calls.length, 1)
  const sent = s.calls[0]
  assert.equal(sent.cc, 'a@example.invalid, b@example.invalid')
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

test('a file changed after the approval: nothing is sent and the owner is told', async () => {
  const s = stand()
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

test('Gmail reporting another set of files is said plainly, not hidden', async () => {
  const s = stand({ reply: () => ({ parts: [{ mime_type: 'text/plain' }] }) })
  const job = s.send({ attachments: [report] })
  await s.settle()
  assert.equal(job.status, 'done')
  assert.match(job.items[0].summary, /Gmail сообщает другой состав вложений/)
  const quiet = stand()
  const j2 = quiet.send({ attachments: [report] })
  await quiet.settle()
  assert.match(j2.items[0].summary, /состав Gmail не вернул/)
})

test('the same text with another file is another letter, not «already sent»', async () => {
  const s = stand()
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

test('the preview names copies and files by name and size, without their bytes', async () => {
  const s = stand()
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
  test(`a letter with ${what} is refused with the reason; nothing is sent`, async () => {
    const s = stand()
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

test('copies: one address each, lower case, no duplicates; a bad one refuses', () => {
  assert.deepEqual(recipientsOf('A@x.ru, a@x.ru;b@x.ru'), ['a@x.ru', 'b@x.ru'])
  assert.deepEqual(recipientsOf(undefined), [])
  assert.throws(() => recipientsOf('a@x.ru, нет-адреса'), /некорректный адрес/)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments({ parts: [{ filename: 'a.md', body: { size: 3 } }] })), true)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments({ parts: [{ filename: 'a.md', body: { size: 4 } }] })), false)
  assert.equal(attachmentsMatch([{ filename: 'a.md', size: 3 }], sentAttachments(null)), null)
})

test('the sent letter read back from Gmail proves the file: name and size (shape seen live 07.12.2026)', async () => {
  const { connectorPayload } = await import('../agents/connectorRpc.mjs')
  const readBack = { content: [{ type: 'text', text: JSON.stringify({ id: '0000000000000001', label_ids: ['SENT'], payload: { mime_type: 'multipart/mixed', filename: '', body: { size: 0 },
    parts: [{ mime_type: 'text/plain', filename: '', body: { size: 169 } }, { mime_type: 'text/markdown', filename: 'rassmotrenie-22-zapisey.md', body: { size: 10256, attachment_id: 'x' } }] } }) }] }
  const sent = sentAttachments(connectorPayload(readBack))
  assert.deepEqual(sent, [{ filename: 'rassmotrenie-22-zapisey.md', size: 10256 }])
  assert.equal(attachmentsMatch([{ filename: 'rassmotrenie-22-zapisey.md', size: 10256 }], sent), true)
  assert.equal(attachmentsMatch([{ filename: 'rassmotrenie-22-zapisey.md', size: 10255 }], sent), false)
  assert.equal(connectorPayload({ isError: true, content: [] }), null)
})
