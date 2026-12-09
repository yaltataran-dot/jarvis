// Copies only the tables the signer needs (mandatory_rules, mandatory_release_approvals) into a fresh non-WAL
// database, so the signing service reads a small read-only copy and never the whole knowledge base.
// usage: node rules-snapshot.mjs --db LIVE.db --out SNAPSHOT.db   (run by root before each signing)
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { db: { type: 'string' }, out: { type: 'string' } } })
if (!values.db || !values.out) throw new Error('usage: rules-snapshot.mjs --db LIVE.db --out SNAPSHOT.db')
const TABLES = ['mandatory_rules', 'mandatory_release_approvals']
const src = new DatabaseSync(values.db, { readOnly: true })
rmSync(values.out, { force: true })
const dst = new DatabaseSync(values.out)
try {
  src.exec('BEGIN')
  const objects = src.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND tbl_name IN (${TABLES.map(() => '?').join(',')})
    ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`).all(...TABLES)
  // rows first, triggers last: the immutability triggers would otherwise reject the copy
  for (const o of objects.filter((x) => x.type === 'table')) dst.exec(o.sql)
  for (const table of TABLES) {
    const rows = src.prepare(`SELECT * FROM ${table}`).all()
    for (const row of rows) {
      const names = Object.keys(row)
      dst.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...Object.values(row))
    }
  }
  for (const o of objects.filter((x) => x.type !== 'table')) dst.exec(o.sql)
  src.exec('COMMIT')
} finally {
  src.close()
  dst.close()
}
