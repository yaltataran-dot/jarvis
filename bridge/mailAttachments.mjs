/**
 * Files for a JARVIS letter (owner TZ 07.12.2026, item 4). The owner names a document from the JARVIS documents folder
 * (<knowledge dir>/docs — the same list «покажи документы» reads); the bridge reads its bytes and hands them to the hub,
 * which keeps them under their SHA-256 and binds the send to them. Only plain files from that one folder: no path, no
 * link, nothing from elsewhere on the server.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

export const ATTACH_TYPES = {
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
}
const NAME = /^[\p{L}\d][\p{L}\d ._()-]{0,140}\.([A-Za-z0-9]{1,5})$/u
export const ATTACH_BYTES_MAX = 8 * 1024 * 1024
export const LETTER_BYTES_MAX = 10 * 1024 * 1024

/** The documents that can go with a letter: name, size. */
export function attachableDocs(dir) {
  try {
    return readdirSync(dir).filter((name) => {
      const ext = NAME.exec(name)?.[1]?.toLowerCase()
      if (!ext || !ATTACH_TYPES[ext]) return false
      const st = lstatSync(join(dir, name))
      return st.isFile() && st.size > 0 && st.size <= ATTACH_BYTES_MAX
    }).map((name) => ({ name, bytes: lstatSync(join(dir, name)).size }))
  } catch {
    return []
  }
}

/**
 * args.attachments as the model gives it — document names — into the hub's form { filename, mime_type, base64 }.
 * Throws (nothing is sent) on a name that is not one of those documents.
 */
export function resolveAttachments(dir, list) {
  if (list == null || (Array.isArray(list) && !list.length)) return []
  const names = Array.isArray(list) ? list : [list]
  if (names.length > 5) throw new Error('К письму можно приложить не больше пяти документов: письмо не отправлено.')
  const docs = attachableDocs(dir)
  const missing = (name) => new Error(`Документа «${String(name).slice(0, 120)}» нет в папке документов JARVIS: письмо не отправлено. Приложить можно только документ из списка documents_list.`)
  const picked = names.map((raw) => {
    const name = typeof raw === 'string' ? basename(raw.trim()) : typeof raw?.name === 'string' ? basename(raw.name.trim()) : ''
    // the exact name first; a name differing only in case is taken only when it is the one such document (codex audit)
    const exact = docs.find((d) => d.name === name)
    const loose = docs.filter((d) => d.name.toLowerCase() === name.toLowerCase())
    if (!exact && loose.length > 1) throw new Error(`Документов с именем «${name.slice(0, 120)}» несколько (разный регистр): назовите точное имя. Письмо не отправлено.`)
    const doc = exact ?? loose[0]
    if (!doc) throw missing(name || raw)
    return doc
  })
  // the sizes are checked before any file is read (codex audit)
  if (picked.reduce((sum, d) => sum + d.bytes, 0) > LETTER_BYTES_MAX) throw new Error('Документы вместе больше 10 МБ: письмо не отправлено.')
  return picked.map((doc) => {
    const ext = NAME.exec(doc.name)[1].toLowerCase()
    return { filename: doc.name, mime_type: ATTACH_TYPES[ext], base64: readPlain(join(dir, doc.name)).toString('base64') }
  })
}

/**
 * The file's bytes, read through one descriptor that refuses a link (O_NOFOLLOW) and is checked as one plain file with
 * one name, within the size limit — the entry cannot be swapped between the check and the read (codex audit).
 */
function readPlain(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw new Error('Документ недоступен для вложения: письмо не отправлено.')
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.nlink !== 1 || st.size <= 0 || st.size > ATTACH_BYTES_MAX) throw new Error('Документ недоступен для вложения: письмо не отправлено.')
    const buf = Buffer.alloc(st.size)
    let at = 0
    while (at < st.size) {
      const n = readSync(fd, buf, at, st.size - at, at)
      if (!n) break
      at += n
    }
    if (at !== st.size) throw new Error('Документ изменился во время чтения: письмо не отправлено.')
    return buf
  } finally {
    closeSync(fd)
  }
}
