/**
 * Files for a JARVIS letter (owner TZ 07.12.2026, item 4). The owner names a document from the JARVIS documents folder
 * (<knowledge dir>/docs — the same list «покажи документы» reads); the bridge reads its bytes and hands them to the hub,
 * which keeps them under their SHA-256 and binds the send to them. Only plain files from that one folder: no path, no
 * link, nothing from elsewhere on the server.
 */
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

export const ATTACH_TYPES = {
  md: 'text/markdown', txt: 'text/plain', csv: 'text/csv', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
}
const NAME = /^[\p{L}\d][\p{L}\d ._()-]{0,140}\.([A-Za-z0-9]{1,5})$/u
export const ATTACH_BYTES_MAX = 8 * 1024 * 1024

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
  return names.map((raw) => {
    const name = typeof raw === 'string' ? basename(raw.trim()) : typeof raw?.name === 'string' ? basename(raw.name.trim()) : ''
    const doc = docs.find((d) => d.name === name) ?? docs.find((d) => d.name.toLowerCase() === name.toLowerCase())
    if (!doc) throw new Error(`Документа «${String(name || raw).slice(0, 120)}» нет в папке документов JARVIS: письмо не отправлено. Приложить можно только документ из списка documents_list.`)
    const ext = NAME.exec(doc.name)[1].toLowerCase()
    return { filename: doc.name, mime_type: ATTACH_TYPES[ext], base64: readFileSync(join(dir, doc.name)).toString('base64') }
  })
}
