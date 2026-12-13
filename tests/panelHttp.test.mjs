import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { chmod, copyFile, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Script } from 'node:vm'
import { createPanelHttp } from '../bridge/panel/http.mjs'

const origin = 'https://jarvis.example.invalid'
const queryRoutes = ['overview', 'search', 'lessons', 'skills', 'history', 'contradictions', 'stale', 'archive', 'usage']
const privateFields = { token: 'private', env: { KEY: 'private' }, args: ['private'], path: '/private/path' }

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(process.cwd(), '.panel-http-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const queries = Object.fromEntries(queryRoutes.map((route) => [route, () => Array.from({ length: 110 }, (_, id) => ({ id }))]))
  queries.overview = () => ({ knowledge: { byProject: { tech: 42 } } })
  const bodies = {
    registry: { helpers: [
      {
        descriptor: { id: 'codex', label: 'Codex', connection: { type: 'cli', ...privateFields }, categories: ['code'] },
        status: 'ready', load: { activeJobs: 4, leases: 1, slotBusy: true },
        limits: { daily: [{ unit: 'jobs', perDay: 5, used: 2, timezone: 'Europe/Moscow', remaining: 3 }], limitedCategories: [], subscriptionRemaining: null },
        hold: null, stats: {}, recentErrors: [],
      },
      {
        descriptor: { id: 'local', label: 'Local', connection: { type: 'local-http', ...privateFields }, categories: [] },
        status: 'busy', load: { activeJobs: 1, leases: 1, slotBusy: true },
        limits: { daily: [{ unit: 'requests', perDay: 10, used: 1, timezone: 'UTC', remaining: 9 }], limitedCategories: [], subscriptionRemaining: null },
        hold: null, stats: {}, recentErrors: [],
      },
    ] },
    overview: { at: '2026-12-11T12:00:00Z', rules: {}, counts: { byState: { QUEUED: 0, RUNNING: 1, COMPLETED: 193 } }, active: [], agents: [] },
    graphs: { graphs: ['running', 'paused', 'done', 'failed', 'cancelled'].map((status, i) => ({ id: 'graph-' + i, project: 'tech', status, nodes: [] })) },
    plans: { plans: ['pending', 'checked', 'approved', 'cancelled'].map((status) => ({ status })) },
  }
  const handle = createPanelHttp({
    queries, hub: { call: async (method, path) => {
      assert.equal(method, 'GET')
      const body = bodies[path.split('/').pop()]
      return body ? { ok: true, status: 200, body } : { ok: false, status: 404, body: {} }
    } },
    knowledgeDir: () => dir, backupsDir: dir, viaSite: (req) => req.verified,
    principals: [{ id: 'owner', role: 'owner', read: ['tech', 'shared'], write: ['tech'] },
      { id: 'agent', role: 'agent', read: ['shared', 'tech'] }],
    liveRegistry: { configured: () => ({ tools: { ...privateFields } }) },
    ...options,
  })
  const request = async (url, { method = 'GET', verified = true, headers = {} } = {}) => {
    const result = {}
    result.handled = await handle({ url, method, verified, headers }, {
      writeHead: (status, responseHeaders) => Object.assign(result, { status, headers: responseHeaders }),
      end: (body) => {
        result.body = body
        if (result.headers['content-type'].startsWith('application/json')) result.json = JSON.parse(body)
      },
    })
    return result
  }
  return { dir, request }
}

test('all GET API routes return bounded JSON and configured counts', async (t) => {
  const { dir, request } = await fixture(t)
  for (let i = 0; i < 32; i++) {
    await writeFile(join(dir, 'backup-' + i), 'data')
  }
  await symlink('backup-31', join(dir, 'linked'))
  for (const route of [...queryRoutes, 'projects', 'agents', 'queues', 'models', 'mcp', 'backups']) {
    const result = await request('/panel/api/' + route)
    assert.equal(result.status, 200, route)
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.ok(result.json)
    assert.ok(result.body.length < 20_000)
    if (Array.isArray(result.json)) assert.ok(result.json.length <= 100)
  }
  const projects = (await request('/panel/api/projects')).json
  assert.deepEqual(projects.find((p) => p.project === 'tech'), { project: 'tech', count: 42, read: ['owner', 'agent'], write: ['owner'] })
  assert.deepEqual(projects.find((p) => p.project === 'shared').read, ['owner'])
  assert.deepEqual((await request('/panel/api/queues')).json, { jobs: { QUEUED: 0, RUNNING: 1, COMPLETED: 193 }, activeGraphs: 2, activePlans: 3 })
  const backups = (await request('/panel/api/backups')).json
  assert.equal(backups.length, 32)
  assert.deepEqual(backups.map(({ name }) => name).sort(), Array.from({ length: 32 }, (_, i) => 'backup-' + i).sort())
  assert.ok(backups.every((entry) => Object.keys(entry).length === 1))
})

test('route ownership, method checks and site authentication', async (t) => {
  const { request } = await fixture(t)
  assert.equal((await request('/panel-other')).handled, false)
  assert.equal((await request('/panel/api/unknown')).status, 404)
  assert.equal((await request('/panel/api/search/', { method: 'POST' })).status, 404)
  assert.equal((await request('/panel/api/search', { method: 'POST' })).headers.allow, 'GET')
  assert.equal((await request('/panel/api/backup')).status, 405)
  assert.equal((await request('/panel', { method: 'OPTIONS' })).status, 405)
  assert.equal((await request('/panel', { verified: false })).status, 403)
})

test('validated params reach queries and internal failures return generic JSON', async (t) => {
  let options
  const { request } = await fixture(t, { queries: {
    search: (params) => { options = params; return [{ id: 1 }, { id: 2 }] },
    overview: () => { throw new Error('/private/path') },
  } })
  for (const query of ['project=unknown', 'limit=0', 'limit=101', 'limit=2x', 'limit=1&limit=2', 'q=' + 'x'.repeat(101)]) {
    assert.equal((await request('/panel/api/search?' + query)).status, 400, query)
  }
  assert.deepEqual((await request('/panel/api/search?project=tech&limit=1&q=a%3Fb')).json, [{ id: 1 }])
  assert.deepEqual(options, { project: 'tech', limit: 1, q: 'a?b' })
  const failure = await request('/panel/api/overview')
  assert.equal(failure.status, 500)
  assert.deepEqual(failure.json, { error: 'panel-failed' })
})

test('hub failures leave dependent sections unavailable', async (t) => {
  for (const call of [async () => ({ ok: false, status: 503, body: {} }), async () => { throw new Error('offline') }]) {
    const { request } = await fixture(t, { hub: { call } })
    for (const route of ['agents', 'queues', 'models']) {
      const result = await request('/panel/api/' + route)
      assert.equal(result.status, 200)
      assert.deepEqual(result.json, { unavailable: true })
    }
  }
})

test('agent, model and MCP responses contain only projected fields', async (t) => {
  const { request } = await fixture(t)
  function scan(value) {
    for (const [key, nested] of Object.entries(value)) {
      assert.doesNotMatch(key, /token|secret|password|env|args|key|path/i)
      if (nested && typeof nested === 'object') scan(nested)
    }
  }
  for (const route of ['agents', 'mcp', 'models']) {
    const { json, body } = await request('/panel/api/' + route)
    scan(json)
    assert.doesNotMatch(body, /private/)
  }
  const { json } = await request('/panel/api/agents')
  assert.deepEqual(json.clients, [])
  assert.deepEqual(json.agents, [
    { id: 'codex', kind: 'cli', status: 'ready', limits: [{ unit: 'jobs', perDay: 5, used: 2, remaining: 3 }], activeJobs: 4 },
    { id: 'local', kind: 'local-http', status: 'busy', limits: [{ unit: 'requests', perDay: 10, used: 1, remaining: 9 }], activeJobs: 1 },
  ])
  assert.deepEqual((await request('/panel/api/models')).json, [{ id: 'local', status: 'busy', limits: { daily: 10, used: 1, remaining: 9 } }])
  assert.deepEqual((await request('/panel/api/mcp')).json, [{ name: 'tools', status: 'configured' }])
})

test('backup requires the production origin and limits writes to once a minute', async (t) => {
  let time = 0
  let calls = 0
  let release
  const pending = new Promise((resolve) => { release = resolve })
  const { request, dir } = await fixture(t, {
    now: () => time,
    backupKnowledge: async ({ dir, to: outFile, outDir = dirname(outFile) }) => {
      calls++
      assert.equal(outDir, join(dir, 'backups-panel'))
      assert.ok((await stat(outDir)).isDirectory())
      await pending
      await writeFile(outFile, 'data')
    },
  })
  const post = (headers, verified) => request('/panel/api/backup', { method: 'POST', headers, verified })
  for (const headers of [{}, { origin: 'https://other.invalid' }, { origin: origin + '.invalid' }]) {
    assert.equal((await post(headers)).status, 403)
  }
  assert.equal((await post({ origin }, false)).status, 403)
  const first = post({ origin })
  assert.equal((await post({ origin })).status, 429)
  release()
  const result = await first
  assert.equal(result.status, 200)
  const { name } = result.json
  assert.match(name, /^knowledge-1970-01-01T00-00-00-000Z-[0-9a-f]{12}\.db$/)
  const backups = (await request('/panel/api/backups')).json
  assert.deepEqual(backups.find((entry) => entry.name === name), {
    name, size: 4, mtime: (await stat(join(dir, 'backups-panel', name))).mtime.toISOString(),
  })
  time = 59_999
  assert.equal((await post({ origin })).status, 429)
  time = 60_000
  assert.equal((await post({ origin })).status, 200)
  assert.equal(calls, 2)
})

test('backup serializes handlers and uses distinct names at the same timestamp', async (t) => {
  let release
  let started
  const pending = new Promise((resolve) => { release = resolve })
  const writing = new Promise((resolve) => { started = resolve })
  const now = () => 0
  const first = await fixture(t, { now, backupKnowledge: async ({ to }) => {
    started()
    await pending
    await writeFile(to, 'data')
  } })
  const second = await fixture(t, { now, knowledgeDir: () => first.dir,
    backupKnowledge: ({ to }) => writeFile(to, 'data'),
  })
  const post = ({ request }) => request('/panel/api/backup', { method: 'POST', headers: { origin } })
  const inProgress = post(first)
  await Promise.race([writing, inProgress])
  try {
    assert.equal((await post(second)).status, 429)
  } finally {
    release()
  }
  const a = await inProgress
  const b = await post(second)
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.notEqual(a.json.name, b.json.name)
  assert.deepEqual((await readdir(join(first.dir, 'backups-panel'))).sort(), [a.json.name, b.json.name].sort())
})

test('backup rejects missing, empty and nonregular output and cleans up failed writes', async (t) => {
  for (const backupKnowledge of [
    async () => {},
    ({ to }) => writeFile(to, ''),
    ({ to }) => mkdir(to),
    async ({ to }) => {
      await writeFile(to, 'partial data')
      await writeFile(to + '-wal', 'sidecar')
      throw new Error('writer failed')
    },
  ]) {
    const { dir, request } = await fixture(t, { backupKnowledge })
    const result = await request('/panel/api/backup', { method: 'POST', headers: { origin } })
    assert.equal(result.status, 500)
    assert.deepEqual(result.json, { error: 'backup-failed' })
    assert.deepEqual(await readdir(join(dir, 'backups-panel')), [])
  }
})

test('page uses a fresh CSP nonce and safe DOM rendering', async (t) => {
  const { request } = await fixture(t)
  const first = await request('/panel')
  const second = await request('/panel/')
  for (const page of [first, second]) {
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /^text\/html/)
    assert.equal(page.headers['x-content-type-options'], 'nosniff')
    const [, nonce, script] = /<script nonce="([^"]+)">([\s\S]+)<\/script>/.exec(page.body)
    assert.ok(page.headers['content-security-policy'].includes(`script-src 'nonce-${nonce}'`))
    assert.ok(page.headers['content-security-policy'].includes("frame-ancestors 'self'"))
    assert.doesNotMatch(page.body, /innerHTML/)
    assert.ok(Buffer.byteLength(page.body) < 30_000)
    assert.doesNotThrow(() => new Script(script))
    assert.match(script, /\['history', 'История изменений'\]/)
    assert.match(script, /\['usage', 'Журнал обращений', 'journal'\]/)
    assert.match(script, /part === 'journal'.*offered: data\.offered, outcomes: data\.outcomes/)
    assert.match(page.body, /<meta name="viewport" content="width=device-width, initial-scale=1">/)
    assert.match(page.body, /nav button \{ min-height: 44px/)
    assert.match(page.body, /\.table-scroll \{ overflow-x: auto/)
    assert.match(page.body, /table \{[^}]*min-width:/)
    assert.match(script, /element\('div', parent\)\s+wrapper\.className = 'table-scroll'\s+const table = element\('table', wrapper\)/)
    assert.match(page.body, /хранятся последние 14/)
    assert.match(script, /response\.headers\.get\('x-panel-free-bytes'\)/)
  }
  assert.notEqual(first.headers['content-security-policy'], second.headers['content-security-policy'])
})

test('backup refuses less than 500 MB and reports available space', async (t) => {
  let time = 0
  let blocks = 499_999
  let calls = 0
  const { dir, request } = await fixture(t, {
    now: () => time,
    backupKnowledge: async ({ to }) => {
      calls++
      await writeFile(to, 'data')
    },
  })
  const mock = t.mock.method(fs, 'statfs', async (path) => {
    assert.equal(path, dir)
    return { bavail: blocks, bsize: 1000, bfree: 900_000 }
  })
  syncBuiltinESMExports()
  try {
    const listing = await request('/panel/api/backups')
    assert.equal(listing.headers['x-panel-free-bytes'], '499999000')
    const post = () => request('/panel/api/backup', { method: 'POST', headers: { origin } })
    const refusal = await post()
    assert.equal(refusal.status, 507)
    assert.deepEqual(refusal.json, { error: 'low-disk' })
    assert.equal(calls, 0)
    await assert.rejects(stat(join(dir, 'backups-panel')), { code: 'ENOENT' })
    time += 60_000
    blocks++
    assert.equal((await post()).status, 200)
    assert.equal(calls, 1)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('backup retains the new file and the 13 newest valid names by timestamp', async (t) => {
  const { dir, request } = await fixture(t, {
    now: () => 0,
    backupKnowledge: async ({ to }) => {
      await writeFile(to, 'data')
      await writeFile(to + '-wal', '')
      await writeFile(to + '-shm', 'data')
    },
  })
  const out = join(dir, 'backups-panel')
  await mkdir(out)
  const old = Array.from({ length: 16 }, (_, i) => `knowledge-2000-01-${String(i + 1).padStart(2, '0')}T00-00-00-000Z${i === 15 ? '-abcdef123456' : ''}.db`)
  for (const [i, name] of old.entries()) {
    await writeFile(join(out, name), 'data')
    await utimes(join(out, name), 100 - i, 100 - i)
  }
  const extras = ['knowledge-2001-01-01T00-00-00-000Z.db', 'knowledge-2001-01-02T00-00-00-000Z.db',
    'knowledge-2001-01-03T00-00-00-000Z.db\n', 'knowledge-2001-02-30T00-00-00-000Z.db',
    'knowledge-2001-01-04T00-00-00Z.db', 'knowledge-2001-01-05T00-00-00-000Z.db.partial',
    'knowledge-2001-01-06T00-00-00-000Z.db']
  await mkdir(join(out, extras[0]))
  await symlink(old[15], join(out, extras[1]))
  for (const name of extras.slice(2, -1)) await writeFile(join(out, name), 'data')
  await writeFile(join(out, extras.at(-1)), '')

  const result = await request('/panel/api/backup', { method: 'POST', headers: { origin } })
  assert.equal(result.status, 200)
  assert.deepEqual((await readdir(out)).sort(), [...old.slice(3), ...extras, result.json.name].sort())
})

test('backup checkpoints committed WAL data into a standalone SQLite copy', async (t) => {
  const { dir, request } = await fixture(t, {
    backupKnowledge: async ({ to }) => {
      await copyFile(source, to)
      await copyFile(source + '-wal', to + '-wal')
    },
  })
  const source = join(dir, 'source.db')
  const db = new DatabaseSync(source)
  let result
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE example (value TEXT); INSERT INTO example VALUES ('committed');")
    result = await request('/panel/api/backup', { method: 'POST', headers: { origin } })
  } finally {
    db.close()
  }
  assert.equal(result.status, 200)
  const out = join(dir, 'backups-panel')
  assert.deepEqual(await readdir(out), [result.json.name])
  const copy = new DatabaseSync(join(out, result.json.name), { readOnly: true })
  try {
    assert.equal(copy.prepare('SELECT value FROM example').get().value, 'committed')
    assert.equal(copy.prepare('PRAGMA journal_mode').get().journal_mode, 'delete')
  } finally {
    copy.close()
  }
})

test('invalid hub and MCP projection values are nulled without dropping rows', async (t) => {
  const path = '/private/path'
  const invalid = 'token-like/value'
  const { request } = await fixture(t, {
    hub: { call: async () => ({ ok: true, status: 200, body: { helpers: [
      { descriptor: { id: path, connection: { type: invalid } }, status: 'ready..pending', limits: { daily: [{ unit: invalid }] } },
      { descriptor: { id: 'm'.repeat(65), connection: { type: 'local-http' } }, status: invalid },
    ] } }) },
    liveRegistry: { configured: () => ({ [path]: { status: invalid }, tools: {} }) },
  })
  const { agents, clients } = (await request('/panel/api/agents')).json
  assert.equal(agents.length, 2)
  assert.deepEqual(agents[0], { id: null, kind: null, status: null, limits: [{ unit: null, perDay: null, used: null, remaining: null }], activeJobs: null })
  assert.deepEqual(clients, [])
  const [model] = (await request('/panel/api/models')).json
  assert.equal(model.id, null)
  assert.equal(model.status, null)
  assert.deepEqual((await request('/panel/api/mcp')).json, [{ name: null, status: null }, { name: 'tools', status: 'configured' }])
})

test('hub deadlines release slots even when calls never settle', async (t) => {
  const calls = []
  const { request } = await fixture(t, {
    hub: { call: () => new Promise((resolve) => calls.push(resolve)) },
  })
  const models = () => request('/panel/api/models')
  const first = models()
  const second = models()
  assert.deepEqual((await models()).json, { unavailable: true })
  assert.equal(calls.length, 2)
  for (const result of await Promise.all([first, second])) assert.deepEqual(result.json, { unavailable: true })
  const next = models()
  const other = models()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 4)
  calls[0]({ ok: true, status: 200, body: { helpers: [] } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual((await models()).json, { unavailable: true })
  assert.equal(calls.length, 4)
  calls[2]({ ok: true, status: 200, body: { helpers: [] } })
  calls[3]({ ok: true, status: 200, body: { helpers: [] } })
  for (const result of await Promise.all([next, other])) assert.deepEqual(result.json, [])
})

test('backup refuses a symlinked directory and repairs mode before writing', async (t) => {
  let time = 0
  let calls = 0
  const { dir, request } = await fixture(t, {
    now: () => time,
    backupKnowledge: async ({ to }) => {
      calls++
      assert.equal((await stat(dirname(to))).mode & 0o777, 0o700)
      await writeFile(to, 'data')
    },
  })
  const out = join(dir, 'backups-panel')
  const target = join(dir, 'target')
  await mkdir(target)
  await symlink(target, out)
  const post = () => request('/panel/api/backup', { method: 'POST', headers: { origin } })
  assert.equal((await post()).status, 500)
  assert.equal(calls, 0)
  await rm(out)
  await mkdir(out)
  for (const mode of [0o755, 0o777]) {
    await chmod(out, mode)
    time += 60_000
    assert.equal((await post()).status, 200)
  }
  assert.equal(calls, 2)
})

test('backup listing bounds local metadata alongside system names', async (t) => {
  const { dir, request } = await fixture(t)
  const panel = join(dir, 'backups-panel')
  await mkdir(panel)
  await Promise.all([
    ...Array.from({ length: 40 }, (_, i) => writeFile(join(panel, 'panel-' + i), 'data')),
    ...Array.from({ length: 210 }, (_, i) => writeFile(join(dir, 'system-' + i), 'data')),
  ])
  let reads = 0, stats = 0
  const { opendir, lstat } = fs
  const openMock = t.mock.method(fs, 'opendir', async (...args) => {
    const directory = await opendir(...args)
    const read = directory.read.bind(directory)
    directory.read = (...params) => {
      reads++
      return read(...params)
    }
    return directory
  })
  const statMock = t.mock.method(fs, 'lstat', (...args) => {
    stats++
    return lstat(...args)
  })
  syncBuiltinESMExports()
  try {
    const { json } = await request('/panel/api/backups')
    assert.equal(reads, 200)
    assert.equal(stats, 31)
    assert.equal(json.filter((entry) => entry.size === 4).length, 28)
    assert.ok(json.some((entry) => entry.name.startsWith('system-') && Object.keys(entry).length === 1))
  } finally {
    openMock.mock.restore()
    statMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('the Claude sign-in section shows both components without any secret', async () => {
  const { createPanelHttp: create } = await import('../bridge/panel/http.mjs')
  const { writeFileSync, mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'panel-claude-'))
  const file = join(dir, 'auth.json')
  writeFileSync(file, JSON.stringify({ checkedAt: 'now', profiles: [{ id: 'developer', state: 'signed-in', needsLogin: false, subscription: 'pro', token: 'leak' }] }))
  const handle = create({ queries: {}, knowledgeDir: () => dir, viaSite: () => true, authStatusFile: file, modelStatus: () => ({ state: 'unauthorized', stop: { code: 'unauthorized' } }) })
  let body = ''
  await handle({ url: '/panel/api/claude', method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = value } })
  const rows = JSON.parse(body)
  assert.equal(rows[0].reauth, 'да')
  assert.equal(rows[1].status, 'signed-in')
  assert.doesNotMatch(body, /leak/)
  rmSync(dir, { recursive: true, force: true })
})
