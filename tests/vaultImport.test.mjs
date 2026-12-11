import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildVault, frontmatter, sha } from '../bridge/vault/model.mjs'
import { readManifest, syncVault } from '../bridge/vault/export.mjs'
import { importVault, scanVault } from '../bridge/vault/import.mjs'
import { runCli } from '../bridge/vault/cli.mjs'

const row = { id: 12, project: 'tech', kind: 'qa', question: 'How does it work?', answer: 'Original answer.', status: 'active', confidence: 'verified' }
const notes = buildVault({ knowledge: [row] }).notes
const path = [...notes.keys()].find((name) => name.startsWith('WIKI/'))
const original = notes.get(path).text
const stamp = '2026-12-11T12:00:00.000Z'

function fixture(t) {
  const dir = mkdtempSync(join(process.cwd(), '.vault-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'vault')
  const write = (path, text) => {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  const inputs = []
  const submit = (input) => { inputs.push(input); return { ok: true } }
  return { dir, root, write, inputs, submit, run: (options) => importVault({ root, submit, ...options }) }
}

test('edited body produces one candidate and a repeat import does not resubmit', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  const edited = original.replace(row.answer, 'Edited answer.').replace('<!-- jarvis:generated -->', '## Связи\nOwner text.\n\n## Связи\n- связано: [[WIKI/tech/qa/12-note|jarvis:knowledge:12]]\n\n<!-- jarvis:generated -->\nIgnored footer.')
  f.write(path, edited)
  const hash = sha(edited)
  assert.deepEqual((await f.run()).submitted, [path])
  assert.deepEqual(f.inputs, [{ project: 'tech', type: 'qa', question: row.question, text: 'Edited answer.\n\n\n## Связи\nOwner text.',
    evidence: `obsidian:${path}@${hash}`, related: 'jarvis:knowledge:12', key: sha(path + hash) }])
  assert.equal(readManifest(f.root).receipts[sha(path) + ':' + hash], true)
  syncVault(f.root, notes)
  assert.deepEqual((await f.run()).submitted, [])
  assert.equal(f.inputs.length, 1)
  assert.equal(readFileSync(join(f.root, path), 'utf8'), edited)
})

test('missing generated marker preserves owner text and flags the note', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  const body = 'Edited answer.\n\n## Связи\nOwner text.'
  for (const suffix of ['', '\n\n## Связи\n- [[Other note]]\n',
    '\n\n## Связи\n- связано: [[WIKI/tech/qa/12-note|jarvis:knowledge:12]]\n\nGenerated footer.']) {
    f.write(path, original.split('<!-- jarvis:generated -->')[0].replace(row.answer, body).trimEnd() + suffix)
    const report = await f.run()
    assert.deepEqual(report.submitted, [path])
    assert.deepEqual(report.markerMissing, [path])
    assert.equal(f.inputs.at(-1).text, body)
    assert.equal(readManifest(f.root).files[path].edited, true)
  }
})

test('protected YAML changes are counted and ignored', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  f.write(path, original.replace('jarvis:knowledge:12', 'jarvis:skill:99').replace('project: "tech"', 'project: "shared"')
    .replace('status: "active"', 'status: "retired"').replace('confidence: "verified"', 'confidence: "unverified"')
    .replace('table: "knowledge"', 'table: "skills"').replace(row.answer, 'Edited answer.'))
  assert.equal((await f.run()).ignoredFields, 5)
  assert.equal(f.inputs.length, 1)
  assert.equal(f.inputs[0].project, 'tech')
  assert.equal(f.inputs[0].type, 'qa')
  assert.equal(f.inputs[0].related, 'jarvis:knowledge:12')
})

test('new note uses its folder project and remains tracked across export', async (t) => {
  const f = fixture(t)
  const added = 'WIKI/helpers/added.md'
  f.write(added, frontmatter({ project: 'tech' }) + '\n# New title\n\nNew body.\n')
  assert.deepEqual((await f.run()).submitted, [added])
  assert.equal(f.inputs[0].type, 'note')
  assert.equal(f.inputs[0].project, 'helpers')
  syncVault(f.root, notes)
  assert.deepEqual((await f.run()).submitted, [])
  f.write(added, '# New title\n\nUpdated local note.')
  assert.deepEqual((await f.run()).submitted, [added])
})

test('moves, unknown projects, malformed headers, private bodies and deleted notes', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  const moved = path.replace('/tech/', '/shared/')
  mkdirSync(dirname(join(f.root, moved)), { recursive: true })
  renameSync(join(f.root, path), join(f.root, moved))
  const malformed = 'WIKI/tech/malformed.md'
  const unknown = 'WIKI/unknown/new.md'
  f.write(malformed, '---\nlinks:\n  - unquoted\n---\n# Title\nBody')
  f.write(unknown, '# New title\nBody')
  const result = await f.run()
  assert.deepEqual(new Set(result.rejected), new Set([moved, malformed, unknown]))
  assert.deepEqual(f.inputs, [])
  f.write(path, original.replace(row.answer, 'Contact sample@example.test.'))
  assert.deepEqual((await f.run()).withheld, [{ path, reasons: ['email'] }])
  assert.deepEqual(f.inputs, [])
})

test('a failed submit remains pending and retry sends the same key', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  f.write(path, original.replace(row.answer, 'Retry this edit.'))
  assert.deepEqual((await f.run({ submit(input) { f.inputs.push(input); return { ok: false } } })).failed, [path])
  assert.deepEqual(readManifest(f.root).receipts, {})
  assert.deepEqual((await f.run()).submitted, [path])
  assert.equal(f.inputs[0].key, f.inputs[1].key)
})

test('CLI export, dry runs, verify, status, and import with fake fetch', async (t) => {
  const f = fixture(t)
  const dir = join(f.dir, 'data')
  const env = { JARVIS_VAULT_DIR: f.root, JARVIS_KNOWLEDGE_DIR: dir, HOME: f.dir }
  mkdirSync(dir)
  const db = new DatabaseSync(join(dir, 'knowledge.db'))
  try {
    db.exec(`CREATE TABLE knowledge(id, project, kind, question, answer, status, confidence);
      INSERT INTO knowledge VALUES (12, 'tech', 'qa', 'How does it work?', 'Original answer.', 'active', 'verified');
      CREATE TABLE lessons(id); CREATE TABLE skills(id);
      CREATE TABLE episodes(id, project, task_id, kind, summary, signature, outcome, created_at)`)
  } finally { db.close() }
  const lines = []
  const calls = []
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal)
  const cli = (...args) => runCli(args, { env, print: (line) => lines.push(line),
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true } } })
  const output = () => JSON.parse(lines.at(-1))
  assert.equal(await cli('status'), 0)
  assert.match(lines.at(-1), /absent/)
  assert.equal(await cli('export', '--dry-run'), 0)
  assert.equal(existsSync(f.root), false)
  assert.equal(await cli('export'), 0)
  assert.ok(output().written.includes(path))
  syncVault(f.root, notes, { now: () => new Date(stamp), withheld: 2 })
  f.write(path, original.replace(row.answer, 'Updated answer.'))
  const extra = 'WIKI/tech/extra.md'
  f.write(extra, '# Extra\nAnother note.')
  const missing = 'SCHEMAS/layers.md'
  rmSync(join(f.root, missing))
  assert.equal(await cli('verify'), 1)
  assert.deepEqual(output(), { missing: [missing], edited: [path], extra: [extra], manifestIssues: [], tooBig: [], truncated: false })
  assert.equal(await cli('status'), 0)
  assert.deepEqual(output(), { notes: notes.size, pendingEdits: 2, conflicts: 0, lastExport: stamp, withheld: 2,
    manifestIssues: [], tooBig: [], truncated: false })
  assert.equal(await cli('import', '--dry-run'), 0)
  assert.deepEqual(new Set(output().pending), new Set([path, extra]))
  assert.equal(calls.length, 0)
  const tokenFile = join(f.dir, '.config/jarvis/memory-token-claude')
  mkdirSync(dirname(tokenFile), { recursive: true })
  const target = join(f.dir, 'token')
  writeFileSync(target, 'fake-token\n', { mode: 0o600 })
  symlinkSync(target, tokenFile)
  assert.equal(await cli('import'), 1)
  assert.match(lines.at(-1), /refused the memory token file/)
  rmSync(tokenFile)
  writeFileSync(tokenFile, 'fake-token\n')
  chmodSync(tokenFile, 0o644)
  assert.equal(await cli('import'), 1)
  assert.match(lines.at(-1), /refused the memory token file/)
  assert.equal(calls.length, 0)
  chmodSync(tokenFile, 0o600)
  assert.equal(await cli('import'), 0)
  assert.equal(await cli('import'), 0)
  assert.equal(calls.length, 2)
  assert.deepEqual(timeout.mock.calls.map(({ arguments: args }) => args), [[20_000], [20_000]])
  assert.equal(calls[0].options.signal, timeout.mock.calls[0].result)
  const byType = new Map(calls.map(({ options }) => { const body = JSON.parse(options.body); return [body.type, body] }))
  assert.equal(calls[0].url, 'http://127.0.0.1:8787/memory/submit')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer fake-token')
  assert.equal(byType.get('solution').text, 'Updated answer.')
  assert.equal(byType.get('recommendation').text, 'Another note.')
  assert.doesNotMatch(lines.join('\n'), /Updated answer|fake-token/)
})

test('invalid manifest entries are reported and cannot supply candidate metadata', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  const manifest = readManifest(f.root)
  const good = manifest.files[path]
  f.write(path, original.replace(row.answer, 'Changed answer.'))
  manifest.files[path] = { ...good, id: 'forged' }
  manifest.files['WIKI/tech/null.md'] = null
  manifest.files['WIKI/tech/project.md'] = { ...good, project: 'unknown' }
  manifest.files['WIKI/tech/hash.md'] = { ...good, hash: 'bad' }
  manifest.files['WIKI/tech/flags.md'] = { ...good, local: 1 }
  const added = 'WIKI/tech/valid.md'
  f.write(added, '# Valid title\nValid body.')
  f.write('.jarvis-vault/manifest.json', JSON.stringify(manifest))
  const report = await f.run()
  assert.deepEqual(new Set(report.manifestIssues), new Set([
    path, 'WIKI/tech/null.md', 'WIKI/tech/project.md', 'WIKI/tech/hash.md', 'WIKI/tech/flags.md',
  ]))
  assert.deepEqual(report.rejected, [path])
  assert.deepEqual(report.submitted, [added])
  assert.equal(f.inputs[0].related, undefined)
})

test('live import lock excludes another import and export through a symlinked root ancestor', async (t) => {
  const f = fixture(t)
  const alias = join(f.dir, 'alias')
  symlinkSync(f.dir, alias)
  const root = join(alias, 'vault')
  syncVault(root, notes)
  f.write(path, original.replace(row.answer, 'One edit.'))
  const { promise, resolve } = Promise.withResolvers()
  const first = f.run({ root, async submit(input) { await promise; return f.submit(input) } })
  try {
    await assert.rejects(f.run(), /Vault is locked/)
    assert.throws(() => syncVault(f.root, notes), /Vault is locked/)
  } finally { resolve() }
  assert.deepEqual((await first).submitted, [path])
  assert.equal(f.inputs.length, 1)
  assert.equal(existsSync(join(f.root, '.jarvis-vault/lock')), false)
})

test('receipt history survives path removal and retains the newest 2000 hashes', async (t) => {
  const f = fixture(t)
  const added = 'WIKI/tech/local.md'
  const original = '# Local note\nOriginal body.'
  const edited = '# Local note\nEdited body.'
  const key = (text) => sha(added) + ':' + sha(text)
  f.write(added, original)
  assert.deepEqual((await f.run()).submitted, [added])
  const file = join(f.root, '.jarvis-vault/manifest.json')
  const manifest = readManifest(f.root)
  for (let i = 0; i < 1999; i++) manifest.receipts[key(String(i))] = true
  writeFileSync(file, JSON.stringify(manifest))
  f.write(added, edited)
  assert.deepEqual((await f.run()).submitted, [added])
  rmSync(join(f.root, added))
  syncVault(f.root, new Map())
  const { receipts, files } = readManifest(f.root)
  assert.equal(files[added], undefined)
  assert.equal(Object.keys(receipts).length, 2000)
  assert.equal(receipts[key(original)], undefined)
  assert.equal(receipts[key(edited)], true)
  f.write(added, edited)
  assert.deepEqual((await f.run()).submitted, [])
})

test('plain YAML scalars work and unsupported YAML constructs are rejected', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  f.write(path, original.replace('kind: "qa"', 'kind: qa').replace('project: "tech"', 'project: tech')
    .replace('status: "active"', 'status: active').replace('links: []', 'links: []\nuses: +2\nchanges_world: FALSE\nconfirmed: ~')
    .replace('confirmed: null\n', '').replace(row.answer, 'Plain scalars.'))
  assert.deepEqual((await f.run()).submitted, [path])
  assert.equal(f.inputs[0].type, 'qa')
  for (const header of ['kind: &a qa', 'kind: *a', 'kind: !tag qa', 'kind: [qa]', 'kind: {value: qa}',
    'kind: qa\nkind: fact', 'kind: qa\n---\n---\nkind: fact']) {
    f.write(path, original.replace('kind: "qa"', header))
    assert.deepEqual((await f.run()).rejected, [path], header)
  }
})

test('oversize Markdown is skipped and tracked separately from missing notes', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  f.write(path, 'x'.repeat(256 * 1024 + 1))
  const result = await f.run()
  assert.deepEqual(result.tooBig, [path])
  assert.deepEqual(result.submitted, [])
  const lines = []
  assert.equal(await runCli(['verify'], { env: { JARVIS_VAULT_DIR: f.root }, print: (line) => lines.push(line) }), 1)
  const report = JSON.parse(lines[0])
  assert.deepEqual(report.tooBig, [path])
  assert.deepEqual(report.missing, [])
})

test('import fixes owned directory and unchanged file modes while skipping symlinks', async (t) => {
  const f = fixture(t)
  syncVault(f.root, notes)
  const file = join(f.root, path)
  const folder = dirname(file)
  const target = join(f.dir, 'target.md')
  writeFileSync(target, '# Outside\nOutside text.')
  chmodSync(target, 0o644)
  symlinkSync(target, join(folder, 'link.md'))
  chmodSync(folder, 0o755)
  chmodSync(file, 0o644)
  assert.equal((await f.run()).modesFixed, 2)
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(statSync(target).mode & 0o777, 0o644)
  assert.equal(f.inputs.length, 0)
})

test('scan stops at 20,000 files and retains hashes without note text', (t) => {
  const f = fixture(t)
  const plain = 'WIKI/tech/plain.md'
  const body = '# Title\nBody.'
  f.write(plain, body)
  assert.deepEqual(scanVault(f.root).disk.get(plain), { hash: sha(body) })
  for (let i = 0; i < 20001; i++) f.write('WIKI/tech/' + i + '.md', '')
  const scan = scanVault(f.root)
  assert.equal(scan.truncated, true)
  assert.equal(scan.disk.size, 20000)
})

const servers = ['bridge/server.mjs', 'server.mjs'].map((path) => new URL('../' + path, import.meta.url)).filter((url) => existsSync(url))
test('server does not import the vault', { skip: !servers.length && 'server.mjs is absent from this copy' }, () => {
  for (const server of servers) assert.doesNotMatch(readFileSync(server, 'utf8'), /vault\//)
})
