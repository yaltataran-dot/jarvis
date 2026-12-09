import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, request } from 'node:http'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { pathToFileURL } from 'node:url'

export const scope = 'dot:work'
export const metadataPath = '/.well-known/oauth-protected-resource/jarvis-dot/mcp'

export function makeVerifier({ issuer, resource, subject, jwks, scope: requiredScope = scope }) {
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer, audience: resource, subject,
        algorithms: ['RS256', 'ES256'], requiredClaims: ['iss', 'aud', 'sub', 'exp'],
      })
      return String(payload.scope ?? '').split(/\s+/).includes(requiredScope)
        || (Array.isArray(payload.scp) && payload.scp.includes(requiredScope))
    } catch { return false }
  }
}

export function makeGateway({ issuer, resource, verify, forward }) {
  const resourceUrl = new URL(resource)
  return async (req, res) => {
    const reply = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(obj))
    }
    const route = (req.url ?? '').split('?')[0]
    if (route === metadataPath && req.method === 'GET') return reply(200, {
      resource, authorization_servers: [issuer], scopes_supported: [scope],
    })
    if (route !== resourceUrl.pathname) return reply(404, { error: 'Not found' })
    if (req.headers.origin && req.headers.origin !== 'https://chatgpt.com'
        && req.headers.origin !== resourceUrl.origin) return reply(403, { error: 'Origin not allowed' })
    const bearer = /^Bearer ([^\s,]{1,8192})$/.exec(req.headers.authorization ?? '')
    if (!bearer || !(await verify(bearer[1]))) {
      res.setHeader('www-authenticate', `Bearer resource_metadata="${resourceUrl.origin}${metadataPath}", scope="${scope}"`)
      return reply(401, { error: 'Unauthorized' })
    }
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      return reply(405, { error: 'Use POST with Streamable HTTP' })
    }
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
      return reply(415, { error: 'Use application/json' })
    let bytes = 0
    const chunks = []
    try {
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 262144) return reply(413, { error: 'Request too large' })
        chunks.push(chunk)
      }
      const result = await forward(Buffer.concat(chunks))
      res.writeHead(result.code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(result.body)
    } catch { if (!res.headersSent) reply(502, { error: 'JARVIS hub unavailable' }) }
  }
}

function hubForwarder(socketPath, token, key = null) {
  return (body) => new Promise((resolve, reject) => {
    const upstream = request({
      socketPath, path: '/mcp', method: 'POST', agent: false, signal: AbortSignal.timeout(20000),
      // Stage 4.1: the gateway's own key in the hub's client registry (acts for dot only); the old bearer until it is set.
      headers: { ...(key ? { 'x-jarvis-client': 'dot-gateway', 'x-jarvis-key': key } : { authorization: 'Bearer ' + token }), 'content-type': 'application/json', 'content-length': body.length },
    }, (reply) => {
      const chunks = []
      let size = 0
      reply.on('data', (part) => {
        size += part.length
        if (size > 262144) reply.destroy(new Error('Hub response too large'))
        else chunks.push(part)
      })
      reply.on('end', () => resolve({ code: reply.statusCode, body: Buffer.concat(chunks) }))
      reply.on('error', reject)
    })
    upstream.on('error', reject).end(body)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {
    DOT_OAUTH_ISSUER: issuer, DOT_OAUTH_JWKS: jwksUrl, DOT_OAUTH_SUBJECT: subject,
    DOT_RESOURCE: resource, JARVIS_DOT_TOKEN: token,
  } = process.env
  const secure = (value) => {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('Expected a plain HTTPS URL')
    return url
  }
  secure(issuer)
  const resourceUrl = secure(resource)
  if (resourceUrl.pathname !== '/jarvis-dot/mcp' || !subject || !/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Missing production gateway configuration')
  const socket = process.env.JARVIS_AGENTS_SOCKET || process.env.HUB_SOCKET
  if (!socket) throw new Error('Set JARVIS_AGENTS_SOCKET or HUB_SOCKET for the Dot Gateway')
  const verify = makeVerifier({ issuer, resource, subject, jwks: createRemoteJWKSet(secure(jwksUrl)) })
  const key = (() => { try { return readFileSync(join(process.env.CREDENTIALS_DIRECTORY ?? '/nonexistent', 'hub-key'), 'utf8').trim() || null } catch { return null } })()
  console.log(`[dot-gateway] hub credential: ${key ? 'registry key' : 'legacy bearer'}`)
  const server = createServer(makeGateway({ issuer, resource, verify, forward: hubForwarder(socket, token, key) }))
  server.requestTimeout = 30000
  server.headersTimeout = 10000
  server.listen(Number(process.env.DOT_GATEWAY_PORT || 18768), '127.0.0.1', () => console.log('[dot-gateway] loopback ready'))
}
