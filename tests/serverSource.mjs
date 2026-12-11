import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { compileFunction } from 'node:vm'
import { createAccess } from '../bridge/access.mjs'

export const serverSource = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r/g, '')

export function sourceBetween(start, end) {
  const from = serverSource.indexOf(start)
  const to = serverSource.indexOf(end, from + start.length)
  assert.ok(from >= 0 && to > from, `Missing server.mjs boundaries: ${start}, ${end}`)
  return serverSource.slice(from, to)
}

// Run the active implementation without starting the SDK or reading service configuration.
export function loadSource(source, result, bindings = {}) {
  const context = {
    RULES_MODE: 'off',
    RULES: null,
    rulesStatus: () => ({ mode: 'off' }),
    rulesForTurn: () => ({ prompt: '' }),
    ruleOutcome: () => {},
    sessionRules: '',
    ...bindings,
  }
  return compileFunction(`"use strict"\n${source}\nreturn (${result})`, Object.keys(context), { filename: 'bridge/server.mjs' })(...Object.values(context))
}

export const pageOrigin = 'https://page.example'

export function loadHttp(bindings, { trusted = true, closed = false } = {}) {
  return loadSource(
    sourceBetween('function corsFor(req)', '// One HTTP server') +
      sourceBetween('const handleRequest =', '\nconst server = http.createServer'),
    'handleRequest',
    {
      ...createAccess({ JARVIS_ALLOWED_ORIGINS: pageOrigin }),
      ACCESS_CLOSED: closed,
      MEMORY_HTTP: async () => false,
      PANEL_HTTP: async () => false,
      trustedClient: () => trusted,
      SCRIBE_TOKEN_PATH: '/scribe-token',
      IMG_PATH_PREFIX: '/img?',
      MEDIA_PATH_PREFIX: '/media?',
      PAGE_PATH_PREFIX: '/page?',
      CALENDAR_PATH: '/calendar',
      USER_FACT_PATHS: {},
      VOICE_ALIAS_PATHS: {},
      MUSIC_PATH: '/music',
      STT_HTTP_PATH: '/stt',
      ...bindings,
    },
  )
}

export function assertHttpGuards(route, { publicRoute = false } = {}) {
  const handler = sourceBetween('const handleRequest =', '\nconst server = http.createServer')
  const at = handler.indexOf(route)
  assert.ok(at >= 0, route)
  for (const guard of ['if (!hostAllowed(req.headers.host)) {', 'if (origin && !originAllowed(origin)) {', 'const cors = corsFor(req)', 'if (ACCESS_CLOSED', "if (req.method === 'OPTIONS')", ...(!publicRoute ? ['&& !trustedClient(req)) {'] : [])]) {
    const index = handler.indexOf(guard)
    assert.ok(index >= 0 && index < at, guard)
  }
}

// One real HTTP exchange over loopback with the active handler, so wire behaviour (resets, partial bodies) is seen.
export async function request(handler, { method = 'GET', url, headers, body = '', onResponse }) {
  const seen = { requestDestroyed: false, response: null, failure: null, attempted: undefined }
  let finished
  const handled = new Promise((resolve) => { finished = resolve })
  const server = createServer(async (req, res) => {
    seen.response = res
    const end = res.end.bind(res)
    res.end = (chunk, ...rest) => { if (chunk !== undefined && typeof chunk !== 'function') seen.attempted = Buffer.from(chunk); return end(chunk, ...rest) }
    const destroy = req.destroy.bind(req)
    req.destroy = (...args) => { seen.requestDestroyed = true; return destroy(...args) }
    try {
      onResponse?.(res)
      await handler(req, res)
    } catch (error) {
      seen.failure = error
      res.destroy()
    }
    finished()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const sent = Object.fromEntries(Object.entries({ host: 'localhost:8787', origin: pageOrigin, ...headers }).filter(([, v]) => v !== undefined))
  const answer = await new Promise((resolve) => {
    const client = httpRequest({ host: '127.0.0.1', port: server.address().port, method, path: url, headers: sent, agent: false }, (res) => {
      const chunks = []
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      res.on('data', (chunk) => chunks.push(chunk)).on('end', done).on('error', done).on('aborted', done)
    })
    client.on('error', () => resolve({ status: undefined, headers: {}, body: Buffer.alloc(0) }))
    client.end(body)
  })
  await handled
  server.closeAllConnections()
  server.close()
  if (seen.failure) throw seen.failure
  const res = seen.response
  // Only what the handler chose is compared: drop what node adds by itself.
  for (const name of ['date', 'connection', 'keep-alive', 'transfer-encoding']) delete answer.headers[name]
  if (answer.headers['content-length'] !== undefined) answer.headers['content-length'] = Number(answer.headers['content-length'])
  return {
    ...answer,
    // A reset may overtake the answer: then report the status the handler attempted, and no body.
    status: answer.status ?? (res.headersSent ? res.statusCode : undefined),
    body: answer.status === undefined && !answer.body.length ? seen.attempted : answer.body,
    destroyed: res.destroyed && !res.writableFinished, writableFinished: res.writableFinished, requestDestroyed: seen.requestDestroyed,
  }
}
