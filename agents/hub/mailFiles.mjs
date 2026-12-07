/**
 * Attachments and copies for a JARVIS letter (owner TZ 07.12.2026, item 4: «полноценная отправка писем с вложениями,
 * CC и BCC»).
 *
 * The bridge hands over each file once, as bytes: { filename, mime_type, base64 }. The hub keeps the bytes in its own
 * folder under their SHA-256 and the letter carries only a reference: { filename, mime_type, sha256, size }. So the
 * approval (its fingerprint) is bound to the exact bytes, the job state stays small, and the bytes are checked again at
 * the moment of sending: a file that changed or vanished means nothing is sent.
 *
 * Gmail gets a multipart/mixed letter: the text first, then each file as an attachment part (base64url).
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const FILES_MAX = 5
export const FILE_BYTES_MAX = 8 * 1024 * 1024
export const LETTER_BYTES_MAX = 10 * 1024 * 1024
export const COPIES_MAX = 20

export const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i
const SHA = /^[a-f0-9]{64}$/
const MIME = /^[a-z]+\/[a-z0-9.+-]{1,100}$/i
const FILENAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,150}\.[A-Za-z0-9]{1,10}$/u
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** A copy list as the owner may give it (one string with commas, or a list) → one valid address each, with a lower-case domain. */
export function recipientsOf(value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return []
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,;]/) : null
  if (!raw || raw.some((v) => typeof v !== 'string')) throw new Error('Адреса копии нужно указать текстом.')
  const list = raw.map((v) => v.trim()).filter(Boolean)
  if (list.some((v) => v.length > 254 || !EMAIL.test(v))) throw new Error('В копии письма есть некорректный адрес: письмо не отправлено.')
  return [...new Set(list.map((v) => {
    const at = v.indexOf('@')
    return v.slice(0, at) + v.slice(at).toLowerCase()
  }))]
}

/** What makes a letter different besides recipient, subject and text: its copies and the exact files. */
export function extrasKey(args = {}) {
  const copies = (v) => { try { return recipientsOf(v).sort() } catch { return ['invalid'] } }
  const files = Array.isArray(args.attachments) ? args.attachments.map((f) => `${f?.sha256 ?? ''}:${f?.filename ?? ''}:${f?.mime_type ?? ''}`).sort() : []
  return JSON.stringify([copies(args.cc), copies(args.bcc), files])
}

export function createMailFiles(dir) {
  const path = (sha) => join(dir, `${sha}.bin`)

  /** Bytes from the bridge → references. Anything malformed is refused before any letter exists. */
  function store(list) {
    if (list == null || (Array.isArray(list) && !list.length)) return []
    if (!Array.isArray(list) || list.length > FILES_MAX) throw new Error(`К письму можно приложить от одного до ${FILES_MAX} файлов.`)
    let total = 0
    const pending = new Map()
    const refs = list.map((f) => {
      if (f && typeof f === 'object' && SHA.test(f.sha256 ?? '') && f.base64 === undefined) {
        // Already a reference (the same letter asked again): only one the hub itself holds.
        if (!existsSync(path(f.sha256))) throw new Error('Вложение не найдено: письмо не отправлено.')
        const size = readFileSync(path(f.sha256)).length
        checkSize(size)
        total += size
        return check({ ...f, size })
      }
      if (!f || typeof f.base64 !== 'string' || !BASE64.test(f.base64)) throw new Error('Вложение передано в неверном виде: письмо не отправлено.')
      const bytes = Buffer.from(f.base64, 'base64')
      checkSize(bytes.length)
      total += bytes.length
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      pending.set(sha256, bytes)
      return check({ filename: f.filename, mime_type: f.mime_type, sha256, size: bytes.length })
    })
    if (total > LETTER_BYTES_MAX) throw new Error('Вложения вместе больше 10 МБ: письмо не отправлено.')
    if (new Set(refs.map((r) => r.filename.toLowerCase())).size !== refs.length) throw new Error('Два вложения с одним именем: письмо не отправлено.')
    for (const [sha256, bytes] of pending) {
      if (existsSync(path(sha256))) continue
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const tmp = `${path(sha256)}.${process.pid}.tmp`
      writeFileSync(tmp, bytes, { mode: 0o600 })
      renameSync(tmp, path(sha256))
    }
    return refs
  }

  function checkSize(size) {
    if (!size) throw new Error('Вложение пустое: письмо не отправлено.')
    if (size > FILE_BYTES_MAX) throw new Error('Вложение больше 8 МБ: письмо не отправлено.')
  }

  function check({ filename, mime_type, sha256, size }) {
    if (typeof filename !== 'string' || !FILENAME.test(filename.trim())) throw new Error('Некорректное имя вложения: письмо не отправлено.')
    if (typeof mime_type !== 'string' || !MIME.test(mime_type)) throw new Error('Неизвестный тип вложения: письмо не отправлено.')
    return { filename: filename.trim(), mime_type: mime_type.toLowerCase(), sha256, size }
  }

  /**
   * The letter as Gmail receives it, built at the moment of sending from the frozen (approved) letter. Each file is read
   * again and must still be byte for byte what was approved.
   */
  function wire(args) {
    const { to, cc, bcc, subject, response_fields, attachments } = args
    const rest = { to, ...(cc === undefined ? {} : { cc }), ...(bcc === undefined ? {} : { bcc }), subject, response_fields }
    const text = { mime_type: 'text/plain', body: { content: args.payload?.body?.content } }
    if (!Array.isArray(attachments) || !attachments.length) return { ...rest, payload: text }
    const parts = attachments.map((f) => {
      const file = SHA.test(f?.sha256 ?? '') ? path(f.sha256) : null
      const bytes = file && existsSync(file) ? readFileSync(file) : null
      if (!bytes || createHash('sha256').update(bytes).digest('hex') !== f.sha256 || bytes.length !== f.size)
        throw new Error(`Вложение «${f?.filename}» изменилось или пропало после разрешения: письмо не отправлено.`)
      return { mime_type: f.mime_type, filename: f.filename, content_disposition: 'attachment', body: { base64_url_content: bytes.toString('base64url') } }
    })
    return { ...rest, payload: { mime_type: 'multipart/mixed', parts: [text, ...parts] } }
  }

  return { store, wire }
}

/**
 * The files Gmail reports in the sent message (response field «payload»): name and size of each attachment part.
 * null when Gmail returned no structure to compare.
 */
export function sentAttachments(payload) {
  if (!payload || typeof payload !== 'object') return null
  const out = []
  const walk = (p) => {
    if (!p || typeof p !== 'object') return
    if (typeof p.filename === 'string' && p.filename) {
      const size = p.body?.size ?? p.body?.size_estimate
      out.push({ filename: p.filename, size: typeof size === 'number' || (typeof size === 'string' && size.trim()) ? Number(size) : NaN })
    }
    for (const c of Array.isArray(p.parts) ? p.parts : []) walk(c)
  }
  walk(payload)
  return out
}

/** Every approved file is in the sent letter under its name and with its size. */
export function attachmentsMatch(expected, sent) {
  if (!sent) return null
  if (sent.length !== expected.length) return false
  const byName = new Map(sent.map((f) => [f.filename, f.size]))
  if (byName.size !== sent.length) return false
  let match = true
  for (const { filename, size } of expected) {
    if (!byName.has(filename)) return false
    const actual = byName.get(filename)
    if (!Number.isFinite(actual)) match = null
    else if (actual !== size) return false
    byName.delete(filename)
  }
  return match
}
