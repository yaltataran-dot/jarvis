import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { makeChatgptVerifier, makeGateway, metadataPath, scope } from '../bridge/chatgptGateway.mjs'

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

  async function send({ url = path, method = 'POST', token = scope, scheme = 'Bearer', origin, body = '' } = {}) {
    const req = Object.assign(Readable.from([Buffer.from(body)]), {
      url, method, headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `${scheme} ${token}` } : {}),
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
  const { send, rpc, logs } = fixture()
  assert.deepEqual((await send({ method: 'GET', url: metadataPath, token: null })).body, {
    resource, authorization_servers: [issuer], scopes_supported: [scope, 'offline_access'],
  })
  for (const token of [null, 'dot:work', 'offline_access', 'other:work']) {
    const r = await rpc('ping', {}, { token })
    assert.equal(r.status, 401)
    const challenge = `Bearer resource_metadata="https://gateway.example${metadataPath}", scope="${scope}"`
    assert.equal(r.headers['www-authenticate'], token
      ? challenge + ', error="invalid_token", error_description="Token verification failed"' : challenge)
  }
  assert.deepEqual(logs, ['[chatgpt-gateway] auth rejected reason=no-bearer'])
  assert.equal((await rpc('ping', {}, { origin: 'https://other.example' })).status, 403)
  for (const origin of ['https://chatgpt.com', new URL(resource).origin])
    assert.equal((await rpc('ping', {}, { origin })).status, 200)
  assert.equal((await send({ method: 'GET' })).status, 405)
  const denied = fixture({ verify: () => 'insufficient_scope' })
  const response = await denied.rpc('ping')
  assert.equal(response.status, 401)
  assert.match(response.headers['www-authenticate'], /error="insufficient_scope", error_description="Required scope is missing"$/)
  assert.deepEqual(denied.logs, [])
})

async function jwtFixture() {
  const { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } = await import('jose')
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true })
  const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'local' }] })
  const subject = 'google-oauth2|private-subject'
  const email = 'private-email@example.test'
  const logs = []
  const verify = makeChatgptVerifier({ issuer, resource, subject, jwks, log: (line) => logs.push(line) })
  const sign = (claims = {}, header = {}, key = privateKey) => new SignJWT({
    iss: issuer, aud: resource, sub: subject, exp: Math.floor(Date.now() / 1000) + 600,
    scope: `openid ${scope}`, email, azp: 'private-client', jti: 'private-id', ...claims,
  }).setProtectedHeader({ alg: 'RS256', kid: 'local', ...header }).sign(key)
  return { sign, verify, logs, subject, email, generateKeyPair }
}

test('real JWT verification and safe rejection diagnostics', async () => {
  const { sign, verify, logs, subject, email, generateKeyPair } = await jwtFixture()
  const wrongKey = (await generateKeyPair('RS256')).privateKey
  const cases = [
    ['opaque-secret', false, /not-jwt parts=1$/],
    ['a.b.c.d.e', false, /not-jwt parts=5$/],
    [await sign({}, {}, wrongKey), false, /ERR_JWS_SIGNATURE_VERIFICATION_FAILED$/],
    [await sign({}, { kid: 'unknown' }), false, /ERR_JWKS_NO_MATCHING_KEY$/],
    [await sign({}, { alg: 'HS256' }, new Uint8Array(32)), false, /ERR_JOSE_ALG_NOT_ALLOWED alg=HS256 unverified: /],
    [await sign({ aud: 'private-audience' }), false, /ERR_JWT_CLAIM_VALIDATION_FAILED claim=aud$/],
    [await sign({ iss: 'private-issuer' }), false, /ERR_JWT_CLAIM_VALIDATION_FAILED claim=iss$/],
    [await sign({ sub: undefined }), false, /ERR_JWT_CLAIM_VALIDATION_FAILED claim=sub scope=true/],
    [await sign({ exp: undefined }), false, /ERR_JWT_CLAIM_VALIDATION_FAILED claim=exp scope=true/],
    [await sign({ exp: 1 }), false, /ERR_JWT_EXPIRED claim=exp scope=true/],
    [await sign({ sub: 'google-oauth2|other-subject', scope: 'email private-scope' }), false,
      /subject-mismatch provider=google-oauth2 provider_matches=true scope=false scp=false permissions=false known_scopes=email scope_count=2$/],
    [await sign({ sub: 'private-provider|other-subject' }), false,
      /subject-mismatch provider=other provider_matches=false scope=true/],
    [await sign({ scope: 'openid private-scope email', permissions: [scope] }), 'insufficient_scope',
      /insufficient_scope scope=false scp=false permissions=true known_scopes=openid,email scope_count=3$/],
  ]
  for (const [token, expected, reason] of cases) {
    logs.length = 0
    assert.equal(await verify(token), expected)
    assert.equal(logs.length, 1)
    assert.ok(logs[0].startsWith('[chatgpt-gateway] auth rejected reason='))
    assert.match(logs[0], reason)
    for (const secret of [token, subject, email, 'other-subject', 'private-client', 'private-id', 'private-provider',
      'private-scope', 'private-audience', 'private-issuer', ...(token.length > 100 ? token.split('.') : [])])
      assert.ok(!logs[0].includes(secret))
  }
  logs.length = 0
  assert.equal(await verify(await sign()), true)
  assert.match(logs.at(-1), /auth accepted scope=true scp=false permissions=false known_scopes=openid,chatgpt:work scope_count=2 age_s=/)
  assert.equal(await verify(await sign({ scope: '', scp: [scope] })), true)
  assert.match(logs.at(-1), /auth accepted scope=false scp=true permissions=false known_scopes=- scope_count=0 age_s=/)
})

test('authenticated MCP flow with a real verifier', async () => {
  const { sign, verify } = await jwtFixture()
  const { send, rpc, logs } = fixture({ verify })
  const denied = await rpc('tools/list', {}, { token: await sign({ scope: 'openid' }) })
  assert.equal(denied.status, 401)
  assert.match(denied.headers['www-authenticate'], /error="insufficient_scope", error_description="Required scope is missing"$/)
  assert.deepEqual(logs, [])

  const options = { token: await sign(), scheme: 'bEaReR' }
  const init = await rpc('initialize', { protocolVersion: '2025-03-26' }, options)
  assert.equal(init.body.result.protocolVersion, '2025-03-26')
  assert.equal((await send({ ...options, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).status, 202)
  const { tools } = (await rpc('tools/list', {}, options)).body.result
  for (const tool of tools) {
    const schemes = [{ type: 'oauth2', scopes: [scope] }]
    assert.deepEqual(tool.securitySchemes, schemes)
    assert.deepEqual(tool._meta.securitySchemes, schemes)
  }
  assert.deepEqual(value(await rpc('tools/call', { name: 'health_check' }, options)), { ok: true })
  assert.deepEqual(logs, [
    '[chatgpt-gateway] rpc initialize protocol=2025-03-26',
    '[chatgpt-gateway] rpc notifications/initialized',
    '[chatgpt-gateway] rpc tools/list',
    '[chatgpt-gateway] rpc tools/call',
    '[chatgpt-gateway] health_check ok -',
  ])
})

test('MCP initialization, notification, ping and tool schemas', async () => {
  const { rpc, send, logs } = fixture()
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
  await rpc('initialize', { protocolVersion: '2025-03-26\n' })
  await rpc('private-method\n', { protocolVersion: '2025-03-26' })
  assert.deepEqual(logs.slice(-2), ['[chatgpt-gateway] rpc initialize', '[chatgpt-gateway] rpc other'])
})

test('every tool uses the expected upstream route and job field projection', async () => {
  const { tool, calls, logs } = fixture()
  assert.deepEqual(value(await tool('health_check')), { ok: true })
  assert.equal(calls.length, 0)
  const search = { project: 'tech', text: 'search terms' }
  assert.deepEqual(value(await tool('memory_search', search)), { items: [] })
  assert.deepEqual(calls.at(-1), ['memory', 'POST', '/memory/search', { ...search, mode: 'any' }])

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
  assert.equal(logs.filter((line) => !line.startsWith('[chatgpt-gateway] rpc ')).length, 11)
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
  assert.deepEqual(logs, ['[chatgpt-gateway] rpc tools/call', `[chatgpt-gateway] get_task failed ${job.id}`])
})

test('a wrong signing algorithm is refused and named without any claim value', async () => {
  const { SignJWT } = await import('jose')
  const lines = []
  const resource = 'https://example.test/jarvis-chatgpt/mcp'
  const check = makeChatgptVerifier({ issuer: 'https://issuer.test/', resource, subject: 'google-oauth2|owner-1', jwks: async () => { throw new Error('unused') }, log: (l) => lines.push(l) })
  const token = await new SignJWT({ scope: 'chatgpt:work', email: 'someone@example.test' }).setProtectedHeader({ alg: 'HS256' })
    .setIssuer('https://issuer.test/').setAudience(resource).setSubject('google-oauth2|owner-1').setExpirationTime('5m')
    .sign(new TextEncoder().encode('k'.repeat(32)))
  assert.equal(await check(token), false)
  assert.match(lines[0], /ERR_JOSE_ALG_NOT_ALLOWED alg=HS256 unverified: iss_ok=true aud_ok=true sub_ok=true scope=true/)
  assert.doesNotMatch(lines.join('\n'), /owner-1|someone@|issuer\.test|example\.test/)
})

test('PS256 is verified with the issuer key published as RS256, and only that key', async () => {
  const { SignJWT, generateKeyPair, exportJWK, exportPKCS8, importPKCS8, createLocalJWKSet } = await import('jose')
  const issuer = 'https://issuer.test/', resource = 'https://example.test/jarvis-chatgpt/mcp', subject = 'google-oauth2|owner'
  const own = await generateKeyPair('RS256', { extractable: true })
  const other = await generateKeyPair('RS256', { extractable: true })
  const as = async (pair, alg) => importPKCS8(await exportPKCS8(pair.privateKey), alg)
  const jwks = createLocalJWKSet({ keys: [{ ...await exportJWK(own.publicKey), kid: 'k1', alg: 'RS256', use: 'sig' }] })
  const lines = []
  const check = makeChatgptVerifier({ issuer, resource, subject, jwks, log: (l) => lines.push(l) })
  const sign = async ({ pair = own, alg = 'PS256', kid = 'k1', aud = resource, sub = subject, scope = 'chatgpt:work', exp = '5m' } = {}) =>
    new SignJWT({ scope }).setProtectedHeader({ alg, ...(kid ? { kid } : {}) }).setIssuer(issuer).setAudience(aud)
      .setSubject(sub).setIssuedAt().setExpirationTime(exp).sign(await as(pair, alg))
  assert.equal(await check(await sign()), true)
  assert.equal(await check(await sign({ alg: 'RS256' })), true)
  assert.equal(await check(await sign({ pair: other })), false)
  assert.equal(await check(await sign({ kid: 'unknown' })), false)
  assert.equal(await check(await sign({ kid: null })), false)
  assert.equal(await check(await sign({ aud: 'https://example.test/other' })), false)
  assert.equal(await check(await sign({ sub: 'google-oauth2|someone' })), false)
  assert.equal(await check(await sign({ exp: Math.floor(Date.now() / 1000) - 60 })), false)
  assert.equal(await check(await sign({ scope: 'openid' })), 'insufficient_scope')
  assert.equal(await check(await sign({ alg: 'RS512' })), false)
  assert.doesNotMatch(lines.join('\n'), /google-oauth2\|/)
})
