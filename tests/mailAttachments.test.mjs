import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentsServer } from '../bridge/agentsHub.mjs'
import { attachableDocs, resolveAttachments } from '../bridge/mailAttachments.mjs'

/** Owner TZ 07.12.2026, item 4: a letter may carry documents from the JARVIS documents folder, by name. */
function folder() {
  const root = mkdtempSync(join(tmpdir(), 'docs-'))
  const dir = join(root, 'docs')
  mkdirSync(dir)
  writeFileSync(join(dir, 'otchet.md'), '# Отчёт\n')
  writeFileSync(join(dir, 'Прайс 2026.pdf'), Buffer.from([0x25, 0x50, 0x44, 0x46, 0, 1, 2]))
  writeFileSync(join(dir, 'script.sh'), 'echo')
  writeFileSync(join(root, 'secret.txt'), 'outside')
  symlinkSync(join(root, 'secret.txt'), join(dir, 'link.txt'))
  return dir
}

test('a document from the folder goes with the letter byte for byte, with its type', () => {
  const dir = folder()
  const [md, pdf] = resolveAttachments(dir, ['otchet.md', 'прайс 2026.PDF'])
  assert.deepEqual(md, { filename: 'otchet.md', mime_type: 'text/markdown', base64: Buffer.from('# Отчёт\n').toString('base64') })
  assert.equal(pdf.filename, 'Прайс 2026.pdf')
  assert.equal(pdf.mime_type, 'application/pdf')
  assert.deepEqual([...Buffer.from(pdf.base64, 'base64')], [0x25, 0x50, 0x44, 0x46, 0, 1, 2])
})

test('nothing outside the folder, no link, no unknown type: the letter is refused with the reason', () => {
  const dir = folder()
  assert.deepEqual(attachableDocs(dir).map((d) => d.name).sort(), ['otchet.md', 'Прайс 2026.pdf'].sort())
  for (const name of ['link.txt', '../secret.txt', 'script.sh', 'нет-такого.md'])
    assert.throws(() => resolveAttachments(dir, [name]), /нет в папке документов JARVIS: письмо не отправлено/)
  assert.throws(() => resolveAttachments(dir, Array(6).fill('otchet.md')), /не больше пяти/)
  assert.deepEqual(resolveAttachments(dir, []), [])
})

test('agent_workflow sends the named documents to the hub as bytes; a wrong name sends nothing', async () => {
  const dir = folder()
  const calls = []
  const s = agentsServer({ call: async (m, p, body) => { calls.push([m, p, body]); return { ok: true, status: 201, body: { id: 'j-1', status: 'queued' } } } }, null, { docsDir: dir, owner: true })
  const wf = s.instance._registeredTools.agent_workflow
  const step = (attachments) => ({ task: 'письмо с отчётом', steps: [{ id: 'm', tool: 'gmail.send_email', effect: 'send',
    args: { to: 'owner@example.invalid', cc: 'a@example.invalid', subject: 'Отчёт', body: 'Во вложении', attachments } }] })
  await wf.handler(step(['otchet.md']), {})
  assert.equal(calls.length, 1)
  const sent = calls[0][2]
  assert.equal(sent.sendNow, true)
  assert.equal(sent.steps[0].args.cc, 'a@example.invalid')
  assert.deepEqual(sent.steps[0].args.attachments, [{ filename: 'otchet.md', mime_type: 'text/markdown', base64: Buffer.from('# Отчёт\n').toString('base64') }])
  const r = await wf.handler(step(['../secret.txt']), {})
  assert.equal(calls.length, 1, 'nothing went to the hub')
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /нет в папке документов JARVIS: письмо не отправлено/)
})

test('codex audit: a hard link, a case-only twin and an oversize letter are refused before reading', () => {
  const dir = folder()
  linkSync(join(dir, 'otchet.md'), join(dir, 'kopiya.md'))
  assert.throws(() => resolveAttachments(dir, ['kopiya.md']), /недоступен для вложения/)
  writeFileSync(join(dir, 'Plan.md'), 'a')
  writeFileSync(join(dir, 'plan.md'), 'b')
  assert.throws(() => resolveAttachments(dir, ['PLAN.md']), /несколько \(разный регистр\)/)
  assert.equal(resolveAttachments(dir, ['plan.md'])[0].filename, 'plan.md', 'the exact name still works')
  for (const n of ['a', 'b']) writeFileSync(join(dir, `big-${n}.pdf`), Buffer.alloc(6 * 1024 * 1024, 1))
  assert.throws(() => resolveAttachments(dir, ['big-a.pdf', 'big-b.pdf']), /больше 10 МБ/)
})
