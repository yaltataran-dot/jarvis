import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { makeGateway, metadataPath, scope } from '../bridge/chatgptGateway.mjs'

const issuer = 'https://auth.example'
const resource = 'https://gateway.example/jarvis-chatgpt/mcp'
const path = '/jarvis-chatgpt/mcp'
const job = {
  id: 'j-20261208-abcdef', status: 'queued', phase: 'inbox', task: 'Research',
  result: 'Result', summary: 'Summary', note: 'Note', internal: 'do not expose',
}
const { internal, ...publicJob } = job
const reply = (body) => ({ ok: true, body })

function fixture(options = {}) {
  const calls = []
  const logs = []
  const gateway = makeGateway({
    issuer, resource,
    verify: async (token) => token.split('+').includes(scope),
    hub: async (method, path, body) => {
      calls.push(['hub', method, path, body])
      if (path === '/api/jobs?limit=20') return reply({ jobs: [job], internal })
      if (path === '/api/inbox') return reply({ tasks: [job.id] })
      if (path.endsWith('/claim')) return reply({ id: job.id, claim: 'claim-secret' })
      if (path.endsWith('/result')) return reply({ id: job.id, ok: true })
      return reply(job)
    },
    memory: async (method, path, body) => {
      calls.push(['memory', method, path, body])
      return reply(path.endsWith('/search') ? { items: [] } : { id: 7, outcome: 'candidate' })
    },
    log: (line) => logs.push(line),
    ...options,
  })

  async function send({ url = path, method = 'POST', token = scope, origin, body = '' } = {}) {
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      url, method, headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(origin ? { origin } : {}),
      },
    })
    const response = { headers: {} }
    await gateway(req, {
      setHeader: (name, value) => { response.headers[name] = value },
      writeHead: (status, headers) => { response.status = status; Object.assign(response.headers, headers) },
      end: (data) => { response.body = data && JSON.parse(data) },
    })
    return response
  }
  const rpc = (method, params, options) =>
    send({ body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), ...options })
  const tool = (name, args) => rpc('tools/call', { name, arguments: args })
  return { send, rpc, tool, calls, logs }
}

const value = (response) => JSON.parse(response.body.result.content[0].text)

test('metadata, bearer scope, origin and HTTP method', async () => {
  const { send, rpc } = fixture()
  assert.deepEqual((await send({ method: 'GET', url: metadataPath, token: null })).body, {
    resource, authorization_servers: [issuer], scopes_supported: [scope, 'offline_access'],
  })
  for (const token of [null, 'dot:work', 'offline_access', 'other:work']) {
    const r = await rpc('ping', {}, { token })
    assert.equal(r.status, 401)
    assert.equal(r.headers['www-authenticate'], `Bearer resource_metadata="https://gateway.example${metadataPath}", scope="${scope}"`)
  }
  assert.equal((await rpc('ping', {}, { origin: 'https://other.example' })).status, 403)
  for (const origin of ['https://chatgpt.com', new URL(resource).origin])
    assert.equal((await rpc('ping', {}, { origin })).status, 200)
  assert.equal((await send({ method: 'GET' })).status, 405)
})

test('MCP initialization, notification, ping and tool schemas', async () => {
  const { rpc, send } = fixture()
  const init = await rpc('initialize', { protocolVersion: '2025-03-26' })
  assert.equal(init.body.result.protocolVersion, '2025-03-26')
  assert.deepEqual(init.body.result.capabilities, { tools: {} })
  const notification = await send({ body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  assert.equal(notification.status, 202)
  assert.equal(notification.body, undefined)
  assert.deepEqual((await rpc('ping')).body, { jsonrpc: '2.0', id: 1, result: {} })
  const listed = (await rpc('tools/list')).body.result.tools
  const hints = {
    health_check: true, memory_search: true, memory_propose: false, create_research_task: false,
    get_task: true, list_tasks: true, inbox: true, take_task: false, submit_result: false,
  }
  assert.deepEqual(Object.fromEntries(listed.map((tool) => [tool.name, tool.annotations.readOnlyHint])), hints)
  assert.ok(listed.every(({ inputSchema }) => inputSchema.type === 'object' && inputSchema.additionalProperties === false))
})

test('every tool uses the expected upstream route and job field projection', async () => {
  const { tool, calls, logs } = fixture()
  assert.deepEqual(value(await tool('health_check')), { ok: true })
  assert.equal(calls.length, 0)
  const search = { project: 'tech', text: 'search terms' }
  assert.deepEqual(value(await tool('memory_search', search)), { items: [] })
  assert.deepEqual(calls.at(-1), ['memory', 'POST', '/memory/search', search])

  const proposal = { project: 'helpers', type: 'solution', question: 'How?', text: 'An answer', evidence: 'Public source' }
  assert.deepEqual(value(await tool('memory_propose', proposal)), { id: 7, outcome: 'candidate' })
  const candidate = { ...proposal, taskRef: 'chatgpt' }
  const key = createHash('sha256').update(JSON.stringify(candidate)).digest('hex')
  assert.deepEqual(calls.at(-1), ['memory', 'POST', '/memory/submit', { ...candidate, key }])
  await tool('memory_propose', Object.fromEntries(Object.entries(proposal).reverse()))
  assert.equal(calls.at(-1)[3].key, key)

  const research = { task: job.task, depth: 'deep' }
  assert.deepEqual(value(await tool('create_research_task', research)), publicJob)
  const [service, method, route, { requestKey, ...body }] = calls.at(-1)
  assert.deepEqual([service, method, route, body], ['hub', 'POST', '/api/jobs', { type: 'text', research: 'deep', task: job.task }])
  assert.match(requestKey, /^[a-f0-9]{64}\.[a-f0-9]{32}$/)
  await tool('create_research_task', research)
  assert.equal(calls.at(-1)[3].requestKey, requestKey)

  assert.deepEqual(value(await tool('get_task', { id: job.id })), publicJob)
  assert.deepEqual(calls.at(-1), ['hub', 'GET', `/api/jobs/${job.id}`, undefined])
  assert.deepEqual(value(await tool('list_tasks')), { jobs: [publicJob] })
  assert.deepEqual(calls.at(-1), ['hub', 'GET', '/api/jobs?limit=20', undefined])
  assert.deepEqual(value(await tool('inbox')), { tasks: [job.id] })
  assert.deepEqual(calls.at(-1), ['hub', 'GET', '/api/inbox', undefined])
  assert.deepEqual(value(await tool('take_task', { id: job.id })), { id: job.id, claim: 'claim-secret' })
  assert.deepEqual(calls.at(-1), ['hub', 'POST', `/api/inbox/${job.id}/claim`, {}])
  const report = { claim: 'claim-secret', outcome: 'done', report: 'Report body', proposals: [proposal] }
  assert.deepEqual(value(await tool('submit_result', { id: job.id, ...report })), { ok: true, id: job.id })
  assert.deepEqual(calls.at(-1), ['hub', 'POST', `/api/inbox/${job.id}/result`, report])
  assert.equal(logs.length, 11)
  assert.match(logs.at(-1), /submit_result ok j-20261208-abcdef$/)
  assert.doesNotMatch(logs.join('\n'), /claim-secret|Report body|Research|search terms|Public source/)
})

test('rejects closed projects, extra arguments and path traversal before calling upstream', async () => {
  const { tool, calls } = fixture()
  for (const project of ['jarvis', 'shared']) {
    assert.equal((await tool('memory_search', { project, text: 'query' })).body.error.code, -32602)
    assert.equal((await tool('memory_propose', { project, type: 'fact', text: 'text', evidence: 'source' })).body.error.code, -32602)
  }
  assert.equal((await tool('get_task', { id: '../inbox' })).body.error.code, -32602)
  assert.equal((await tool('health_check', { extra: true })).body.error.code, -32602)
  assert.equal(calls.length, 0)
})

test('body cap and rolling 60-call limit', async () => {
  let time = 0
  const { send, tool, logs } = fixture({ now: () => time })
  assert.equal((await send({ body: ' '.repeat(256 * 1024 + 1) })).status, 413)
  for (let i = 0; i < 60; i++) assert.equal((await tool('health_check')).status, 200)
  time = 59_999
  assert.equal((await tool('health_check')).status, 429)
  assert.match(logs.at(-1), /health_check rate-limited -$/)
  time++
  assert.equal((await tool('health_check')).status, 200)
})

test('upstream failures return a generic tool error and one audit line', async () => {
  const { tool, logs } = fixture({ hub: async () => { throw new Error('private upstream details') } })
  const r = await tool('get_task', { id: job.id })
  assert.deepEqual(r.body.result, { isError: true, content: [{ type: 'text', text: 'Tool request failed' }] })
  assert.deepEqual(logs, [`[chatgpt-gateway] get_task failed ${job.id}`])
})
