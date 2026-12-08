import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const scope = 'chatgpt:work'
const mcpPath = '/jarvis-chatgpt/mcp'
export const metadataPath = '/.well-known/oauth-protected-resource' + mcpPath
const BODY_MAX = 256 * 1024
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const string = (maxLength) => ({ type: 'string', minLength: 1, maxLength })
const choice = (...values) => ({ type: 'string', enum: values })
const project = choice('yug-transfer', 'tech', 'helpers')
const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' }

function tool(name, description, readOnlyHint, properties = {}, required = Object.keys(properties)) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, annotations: { readOnlyHint } }
}

const tools = [
  tool('health_check', 'Check the ChatGPT gateway.', true),
  tool('memory_search', 'Search project memory.', true, { project, text: string(500) }),
  tool('memory_propose', 'Submit a candidate for memory review.', false, {
    project, type: choice('fact', 'solution', 'recommendation'), question: { type: 'string', maxLength: 500 },
    text: string(4000), evidence: string(500),
  }, ['project', 'type', 'text', 'evidence']),
  tool('create_research_task', 'Queue a public-source research task.', false, { task: string(2000), depth: choice('standard', 'deep') }),
  tool('get_task', 'Read a task returned by the hub.', true, { id }),
  tool('list_tasks', 'List recent tasks returned by the hub.', true),
  tool('inbox', 'Read the ChatGPT inbox.', true),
  tool('take_task', 'Claim a task in the ChatGPT inbox.', false, { id }),
  tool('submit_result', 'Submit a result for a claimed inbox task.', false, {
    id, claim: string(100), outcome: choice('done', 'failed'), report: string(40000),
    // new findings and lessons: the hub keeps at most three, and they only ever become candidates for review
    proposals: { type: 'array', maxItems: 3, items: { type: 'object', required: ['type', 'project', 'text', 'evidence'], additionalProperties: false,
      properties: { type: choice('solution', 'recommendation', 'fact'), project, question: { type: 'string', maxLength: 300 }, text: string(1500), evidence: string(300) } } },
  }, ['id', 'claim', 'outcome', 'report']),
]

function validArgs(schema, args) {
  return object(args) && schema.required.every((name) => Object.hasOwn(args, name)) &&
    Object.entries(args).every(([name, value]) => {
      if (!Object.hasOwn(schema.properties, name)) return false
      const field = schema.properties[name]
      if (field.type === 'array') return Array.isArray(value) && value.every(object)
      return typeof value === 'string' &&
        (!field.minLength || value.trim().length >= field.minLength) &&
        (!field.maxLength || value.length <= field.maxLength) &&
        (!field.enum || field.enum.includes(value)) &&
        (!field.pattern || (value === value.trim() && new RegExp(field.pattern).test(value)))
    })
}

function jobView(job) {
  const { id, status, phase, task, result, summary, note, answer } = job
  return { id, status, phase, task, result: result ?? answer, summary, note }
}

// Log only known job IDs and numeric memory IDs, never caller-provided text or claim values.
function logId(value) {
  if (Number.isSafeInteger(value) || (typeof value === 'string' && /^j-\d{8}-[a-f0-9]{6}$/.test(value) && value.length === 17)) return value
  return '-'
}

export function makeGateway({ issuer, resource, verify, hub, memory, log = console.log, now = Date.now }) {
  const resourceUrl = new URL(resource)
  const recent = []
  const researchKeys = new Map()
  const upstream = async (call, method, path, body) => {
    const response = await call(method, path, body)
    if (!response.ok || response.body?.ok === false) throw new Error('Rejected')
    return response.body
  }
  const handlers = {
    health_check: () => ({ ok: true }),
    memory_search: (args) => upstream(memory, 'POST', '/memory/search', args),
    memory_propose: ({ project, type, question, text, evidence }) => {
      const candidate = { project, type, question, text, evidence, taskRef: 'chatgpt' }
      return upstream(memory, 'POST', '/memory/submit', { ...candidate, key: hash(candidate) })
    },
    create_research_task: async ({ task, depth }) => {
      const time = now()
      for (const [digest, entry] of researchKeys) {
        if (time >= entry.expires) researchKeys.delete(digest)
      }
      const digest = hash([task, depth])
      let entry = researchKeys.get(digest)
      if (!entry) {
        entry = { key: `${digest}.${randomBytes(16).toString('hex')}`, expires: time + 60_000 }
        researchKeys.set(digest, entry)
      }
      return jobView(await upstream(hub, 'POST', '/api/jobs', { type: 'text', research: depth, task, requestKey: entry.key }))
    },
    get_task: async ({ id }) => jobView(await upstream(hub, 'GET', `/api/jobs/${id}`)),
    list_tasks: async () => ({ jobs: (await upstream(hub, 'GET', '/api/jobs?limit=20')).jobs.map(jobView) }),
    inbox: () => upstream(hub, 'GET', '/api/inbox'),
    take_task: ({ id }) => upstream(hub, 'POST', `/api/inbox/${id}/claim`, {}),
    submit_result: ({ id, ...args }) => upstream(hub, 'POST', `/api/inbox/${id}/result`, args),
  }

  return async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const route = (req.url ?? '').split('?')[0]
    if (route === metadataPath && req.method === 'GET') return reply(200, {
      resource, authorization_servers: [issuer], scopes_supported: [scope, 'offline_access'],
    })
    if (route !== resourceUrl.pathname) return reply(404, { error: 'Not found' })
    if (req.headers.origin && req.headers.origin !== 'https://chatgpt.com'
        && req.headers.origin !== resourceUrl.origin) return reply(403, { error: 'Origin not allowed' })
    const bearer = /^Bearer ([^\s,]{1,8192})$/.exec(req.headers.authorization ?? '')
    if (!bearer || !(await Promise.resolve().then(() => verify(bearer[1])).catch(() => false))) {
      res.setHeader('www-authenticate', `Bearer resource_metadata="${resourceUrl.origin}${metadataPath}", scope="${scope}"`)
      return reply(401, { error: 'Unauthorized' })
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return reply(405, { error: 'Use POST with Streamable HTTP' })
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
      return reply(415, { error: 'Use application/json' })

    let rpc
    try {
      let bytes = 0
      const chunks = []
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        if (bytes > BODY_MAX) {
          res.setHeader('connection', 'close')
          return reply(413, { error: 'Request too large' })
        }
        chunks.push(chunk)
      }
      rpc = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }

    const rpcId = typeof rpc?.id === 'string' || typeof rpc?.id === 'number' ? rpc.id : null
    const rpcError = (status, code, message) => reply(status, { jsonrpc: '2.0', id: rpcId, error: { code, message } })
    const result = (value) => reply(200, { jsonrpc: '2.0', id: rpcId, result: value })
    const selected = rpc?.method === 'tools/call' && tools.find(({ name }) => name === rpc.params?.name)
    const audit = (outcome, id) => log(`[chatgpt-gateway] ${selected?.name ?? 'unknown'} ${outcome} ${logId(id)}`)
    const time = now()
    while (recent.length && time - recent[0] >= 60_000) recent.shift()
    if (recent.length >= 60) {
      if (rpc?.method === 'tools/call') audit('rate-limited')
      res.setHeader('retry-after', String(Math.ceil((recent[0] + 60_000 - time) / 1000)))
      return rpcError(429, -32000, 'Rate limit exceeded')
    }
    recent.push(time)

    if (!object(rpc) || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' ||
        (Object.hasOwn(rpc, 'id') && rpcId === null)) return rpcError(400, -32600, 'Invalid request')
    if (!Object.hasOwn(rpc, 'id')) return reply(202)
    switch (rpc.method) {
      case 'initialize':
        return result({
          protocolVersion: protocols.includes(rpc.params?.protocolVersion) ? rpc.params.protocolVersion : protocols[0],
          capabilities: { tools: {} }, serverInfo: { name: 'jarvis-chatgpt', version: '1.0.0' },
        })
      case 'ping': return result({})
      case 'tools/list': return result({ tools })
      case 'tools/call': {
        const args = rpc.params?.arguments === undefined ? {} : rpc.params.arguments
        if (!selected || !validArgs(selected.inputSchema, args)) {
          audit('invalid')
          return rpcError(200, -32602, 'Invalid tool or arguments')
        }
        let value
        try {
          value = await handlers[selected.name](args)
        } catch {
          audit('failed', args.id)
          return result({ isError: true, content: [{ type: 'text', text: 'Tool request failed' }] })
        }
        audit('ok', value?.id ?? args.id)
        return result({ content: [{ type: 'text', text: JSON.stringify(value) }] })
      }
      default: return rpcError(200, -32601, 'Method not found')
    }
  }
}

function jsonClient(address, headers) {
  return (method, path, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const upstream = request({
      ...address, method, path, agent: false, signal: AbortSignal.timeout(20000),
      headers: { ...headers, ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
    }, async (res) => {
      try {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.destroy()
          return resolve({ ok: false })
        }
        const chunks = []
        let bytes = 0
        for await (const part of res) {
          bytes += part.length
          if (bytes > BODY_MAX) throw new Error('Response too large')
          chunks.push(part)
        }
        resolve({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      } catch (error) { reject(error) }
    })
    upstream.on('error', reject).end(data)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    DOT_OAUTH_ISSUER: issuer, DOT_OAUTH_JWKS: jwksUrl, DOT_OAUTH_SUBJECT: subject,
    CHATGPT_RESOURCE: resource, CREDENTIALS_DIRECTORY: credentials,
  } = process.env
  const secure = (value) => {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('Expected a plain HTTPS URL')
    return url
  }
  secure(issuer)
  if (secure(resource).pathname !== mcpPath || !subject || !credentials) throw new Error('Missing production gateway configuration')
  const credential = (name) => {
    const value = readFileSync(join(credentials, name), 'utf8').trim()
    if (!value) throw new Error('Missing gateway credential')
    return value
  }
  const hub = jsonClient({ socketPath: './run/hub.sock' }, {
    'x-jarvis-client': 'chatgpt-gateway', 'x-jarvis-key': credential('hub-key'),
  })
  const memory = jsonClient({ hostname: '127.0.0.1', port: 8787 }, {
    authorization: 'Bearer ' + credential('memory-token'),
  })
  const [{ createRemoteJWKSet }, { makeVerifier }] = await Promise.all([import('jose'), import('./dotGateway.mjs')])
  const verify = makeVerifier({ issuer, resource, subject, jwks: createRemoteJWKSet(secure(jwksUrl)), scope })
  const server = createServer(makeGateway({ issuer, resource, verify, hub, memory }))
  server.requestTimeout = 30000
  server.headersTimeout = 10000
  server.listen(18769, '127.0.0.1', () => console.log('[chatgpt-gateway] loopback ready'))
}
