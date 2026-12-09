import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

test('hub jobs change status only through the lifecycle helper', () => {
  const root = new URL('../', import.meta.url)
  const files = ['server.mjs', 'jobQueue.mjs', 'workflows.mjs', ...readdirSync(new URL('agents/', root))
    .filter(name => name.endsWith('.mjs')).map(name => 'agents/' + name)]
  // Workflow write receipts and items have their own status, independent of the job.
  const allowed = new Map([
    ['workflows.mjs', new Set(['if (record?.jobId === job.id) record.status = \'done\''])],
  ])
  const assignment = /\b([\w$]+)\s*(?:\.\s*status|\[\s*['"]status['"]\s*\])\s*(?:=(?!=|>)|\|\|=|&&=|\?\?=)/g
  const assignObject = /\bObject\.assign\(\s*(?:job|j)\s*,\s*\{[^}]*\bstatus\s*:/g
  const violations = []
  for (const file of files) {
    const source = readFileSync(new URL(file, root), 'utf8')
    for (const match of source.matchAll(assignment)) {
      if (['i', 'it', 'item', 'r'].includes(match[1])) continue
      const line = source.slice(source.lastIndexOf('\n', match.index) + 1, source.indexOf('\n', match.index)).trim()
      if (!allowed.get(file)?.has(line)) violations.push(file + ' ' + line)
    }
    for (const match of source.matchAll(assignObject)) violations.push(file + ' ' + match[0])
  }
  assert.deepEqual(violations, [])
})
