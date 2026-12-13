// Verify the exact SRI fields changed since a supplied baseline, then tamper
// with each in memory. Inputs are lockfiles, never package code.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifiedIntegrityLines } from '../agents/tools/npmIntegrity.mjs'

const [base, ...files] = process.argv.slice(2)
if (!base || !files.length) throw new Error('Provide baseline and candidate lockfiles')
const published = new Set(readFileSync(base, 'utf8').split(/\r?\n/))
for (const file of files) {
  const raw = readFileSync(file, 'utf8')
  const valid = verifiedIntegrityLines('package-lock.json', raw)
  const lines = raw.split(/\r?\n/)
  let verified = 0
  for (const [index, line] of lines.entries()) {
    if (!line.includes('"integrity": "sha512-') || published.has(line)) continue
    assert.ok(valid.has(index), 'Unverified npm integrity on line ' + (index + 1))
    lines[index] = line.replace(/sha512-./, prefix => prefix.endsWith('A') ? 'sha512-B' : 'sha512-A')
    assert.ok(!verifiedIntegrityLines('package-lock.json', lines.join('\n')).has(index))
    lines[index] = line
    verified++
  }
  assert.ok(verified > 0, 'No new SHA-512 entries tested')
  assert.equal(verifiedIntegrityLines('other.json', raw).size, 0)
  assert.equal(verifiedIntegrityLines('package-lock.json', raw.replace('"packages": {', '"packages": {},\n  "packages": {')).size, 0)
  console.log(file, verified, 'verified, modified digests rejected')
}
