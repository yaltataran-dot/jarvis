// A rollback carries raw memory rows across schemas, including history and ids.
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'

const quote = (name) => '"' + name.replaceAll('"', '""') + '"'
const schema = (db) => db.prepare('PRAGMA user_version').get().user_version
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${quote(table)}`).get().n
const privateWrite = (path, data) => writeFileSync(path, data, { mode: 0o600, flag: 'wx' })
const jsonLines = (header, rows) => [header, ...rows].map((row) => JSON.stringify(row)).join('\n') + '\n'

function tables(db) {
  // table_list distinguishes virtual and shadow tables from real tables in sqlite_master.
  const names = db.prepare(`
    SELECT m.name FROM sqlite_master AS m JOIN pragma_table_list AS p ON p.name = m.name
    WHERE p.schema = 'main' AND p.type = 'table' AND m.type = 'table' AND m.name NOT GLOB 'sqlite_*'
    ORDER BY m.name
  `).all()
  return new Map(names.map(({ name }) => {
    const info = db.prepare('SELECT * FROM pragma_table_info(?)').all(name)
    const key = info.filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name)
    if (!key.length) throw new Error(`${name} has no primary key`)
    return [name, { key, columns: info.map((c) => c.name) }]
  }))
}

// JSON has no blob or lossless 64-bit integer representation.
function encode(value) {
  if (value instanceof Uint8Array) return { blob: Buffer.from(value).toString('base64') }
  if (typeof value === 'number' && (Number.isInteger(value) || !Number.isFinite(value))) return { real: String(value) }
  if (typeof value !== 'bigint') return value
  const n = Number(value)
  return Number.isSafeInteger(n) ? n : { integer: String(value) }
}

function decode(value) {
  if (value && typeof value === 'object') {
    if (typeof value.blob === 'string') return Buffer.from(value.blob, 'base64')
    if (typeof value.integer === 'string') return BigInt(value.integer)
    if (typeof value.real === 'string') return Number(value.real)
    throw new Error('Invalid SQLite value in transfer')
  }
  if (Number.isSafeInteger(value)) return BigInt(value)
  return value
}

const encodeRow = (row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, encode(value)]))
const keyOf = (row, key) => key.map((name) => row[name])
const matches = (row, expected) => row && Object.entries(expected).every(([name, value]) => isDeepStrictEqual(row[name], value))

function readRows(db, table, { key, columns }) {
  const select = db.prepare(`SELECT ${columns.map(quote).join(', ')} FROM ${quote(table)}`)
  select.setReadBigInts(true)
  return new Map(select.all().map((raw) => {
    const row = encodeRow(raw)
    return [JSON.stringify(keyOf(row, key)), row]
  }))
}

export function exportChanges({ file, baseline, to }) {
  const current = new DatabaseSync(file, { readOnly: true })
  let base
  try {
    base = new DatabaseSync(baseline, { readOnly: true })
    current.exec('BEGIN')
    base.exec('BEGIN')
    const after = tables(current)
    const before = tables(base)
    const names = [...new Set([...after.keys(), ...before.keys()])]
    const header = { format: 1, schema: schema(current), baselineSchema: schema(base), exportedAt: new Date().toISOString(), tables: names }
    const changes = []
    const added = []
    for (const table of names) {
      const old = before.get(table)
      const next = after.get(table)
      if (old && next && !isDeepStrictEqual(old.key, next.key)) throw new Error(`Primary key changed in ${table}`)
      const previous = old ? readRows(base, table, old) : new Map()
      for (const [id, row] of next ? readRows(current, table, next) : []) {
        const baseline = previous.get(id)
        const key = keyOf(row, next.key)
        if (!baseline) added.push({ op: 'new', table, key, row })
        else if (!isDeepStrictEqual(row, baseline)) changes.push({ op: 'changed', table, key, baseline, row })
        previous.delete(id)
      }
      for (const baseline of previous.values()) changes.push({ op: 'deleted', table, key: keyOf(baseline, old.key), baseline })
    }
    // Apply changes to existing rows first so a retirement can free a unique key.
    privateWrite(to, jsonLines(header, [...changes, ...added]))
    return { file: to, rows: changes.length + added.length }
  } finally {
    base?.close()
    current.close()
  }
}

function checkIntegrity(db) {
  const checks = db.prepare('PRAGMA integrity_check').all()
  if (checks.length !== 1 || checks[0].integrity_check !== 'ok') throw new Error('SQLite integrity check failed')
}

function verifiedCopy(file, to, db, counts) {
  // The writer holds BEGIN IMMEDIATE, so a separate reader can copy the same
  // committed snapshot without allowing a write between the copy and replay.
  const source = new DatabaseSync(file, { readOnly: true })
  try {
    closeSync(openSync(to, 'wx', 0o600))
    source.prepare('VACUUM INTO ?').run(to)
  } finally {
    source.close()
  }
  const copy = new DatabaseSync(to, { readOnly: true })
  try {
    checkIntegrity(copy)
    if (schema(copy) !== schema(db)) throw new Error('Backup schema mismatch')
    for (const [table, expected] of counts) {
      if (count(copy, table) !== expected) throw new Error(`Backup row count mismatch in ${table}`)
    }
  } finally {
    copy.close()
  }
}

function project(row, columns) {
  return Object.fromEntries(columns.filter((name) => Object.hasOwn(row, name)).map((name) => [name, row[name]]))
}

function replay(db, change, info) {
  const { table, op, key, row, baseline } = change
  const { columns, key: primary } = info
  if (!isDeepStrictEqual(key, keyOf(row, primary)) || key.length !== primary.length ||
      (baseline && !isDeepStrictEqual(key, keyOf(baseline, primary)))) {
    throw new Error(`Invalid transfer key in ${table}`)
  }
  const values = key.map(decode)
  const where = primary.map((name) => `${quote(name)} IS ?`).join(' AND ')
  const name = quote(table)
  const select = db.prepare(`SELECT * FROM ${name} WHERE ${where}`)
  select.setReadBigInts(true)
  const raw = select.get(...values)
  const existing = raw && encodeRow(raw)
  const wanted = project(row, columns)
  if (matches(existing, wanted)) return 'unchanged'
  if (op === 'new' ? existing : !matches(existing, project(baseline, columns))) return 'conflict'

  const fields = Object.keys(wanted)
  db.exec('SAVEPOINT transfer_row')
  try {
    if (op === 'new') {
      db.prepare(`INSERT INTO ${name} (${fields.map(quote).join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`)
        .run(...fields.map((field) => decode(wanted[field])))
    } else {
      const updated = fields.filter((field) => !primary.includes(field) && !isDeepStrictEqual(wanted[field], existing[field]))
      db.prepare(`UPDATE ${name} SET ${updated.map((field) => `${quote(field)} = ?`).join(', ')} WHERE ${where}`)
        .run(...updated.map((field) => decode(wanted[field])), ...values)
    }
  } catch (err) {
    // SQLITE_CONSTRAINT, including the extended CHECK and trigger codes.
    if ((err.errcode & 255) !== 19 || !db.isTransaction) throw err
    db.exec('ROLLBACK TO transfer_row; RELEASE transfer_row')
    return 'constraint'
  }
  db.exec('RELEASE transfer_row')
  const saved = select.get(...values)
  if (!saved || !matches(encodeRow(saved), wanted)) throw new Error(`Transferred row could not be verified in ${table}`)
  return op === 'new' ? 'inserted' : 'updated'
}

export function importChanges({ file, from, report }) {
  const [header, ...changes] = readFileSync(from, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
  if (header?.format !== 1 || !Array.isArray(header.tables)) throw new Error('Unknown memory transfer format')
  for (const change of changes) {
    if (!header.tables.includes(change?.table) || !Array.isArray(change.key) ||
        !['new', 'changed', 'deleted'].includes(change.op) ||
        (change.op !== 'deleted' && !change.row) || (change.op === 'changed' && !change.baseline)) {
      throw new Error('Invalid memory transfer row')
    }
  }
  if (!existsSync(file)) throw new Error(`Database does not exist: ${file}`)
  const db = new DatabaseSync(file)
  const backup = `${file}.before-import-${randomUUID()}.bak`
  const result = { backup, inserted: 0, updated: 0, unchanged: 0, deleted: 0, conflicts: [], droppedColumns: [], leftover: null, leftovers: [] }
  try {
    db.exec('BEGIN IMMEDIATE')
    if (![2, 3].includes(schema(db))) throw new Error('Memory transfer requires target schema 2 or 3')
    const target = tables(db)
    const counts = new Map([...target.keys()].map((table) => [table, count(db, table)]))
    verifiedCopy(file, backup, db, counts)
    const touched = new Set()
    const leftovers = []
    for (const change of changes) {
      const { table, op, key, row } = change
      if (op === 'deleted') {
        result.deleted++
        continue
      }
      const info = target.get(table)
      if (info) {
        const columns = Object.keys(row).filter((column) => !info.columns.includes(column))
        if (columns.length) result.droppedColumns.push({ table, key, columns })
      }
      const outcome = info ? replay(db, change, info) : 'missing-table'
      if (outcome === 'conflict') result.conflicts.push({ table, key, op })
      else if (outcome === 'constraint' || outcome === 'missing-table') {
        leftovers.push(change)
        result.leftovers.push({ table, key, reason: outcome })
      } else {
        result[outcome]++
        if (outcome !== 'unchanged') touched.add(table)
        if (outcome === 'inserted') counts.set(table, counts.get(table) + 1)
      }
    }
    const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL").all()
    for (const { name, sql } of indexes) {
      if (!/^CREATE VIRTUAL TABLE\b[\s\S]*?\bUSING\s+fts5\s*\(/i.test(sql)) continue
      const content = /[,\s(]content\s*=\s*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)"|([\w]+))/i.exec(sql)
      const table = content?.[1]?.replaceAll("''", "'") ?? content?.[2]?.replaceAll('""', '"') ?? content?.[3]
      const index = quote(name)
      if (touched.has(table)) db.exec(`INSERT INTO ${index} (${index}) VALUES ('rebuild')`)
      db.exec(`INSERT INTO ${index} (${index}, rank) VALUES ('integrity-check', 1)`)
    }
    checkIntegrity(db)
    for (const [table, expected] of counts) {
      if (count(db, table) !== expected) throw new Error(`Import row count mismatch in ${table}`)
    }
    if (leftovers.length) {
      result.leftover = `${from}.leftover-${randomUUID()}.jsonl`
      privateWrite(result.leftover, jsonLines({ ...header, tables: [...new Set(leftovers.map(({ table }) => table))] }, leftovers))
    }
    db.exec('COMMIT')
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.close()
  }
  report?.(result)
  return result
}
