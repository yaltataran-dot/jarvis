#!/usr/bin/env node
/**
 * The panel's only door into JARVIS: a small service on a local socket, separate from the bridge so that it can restart
 * the bridge after an account change. The panel (its own user) reaches it with its own key and gets exactly the listed
 * actions: the engine's Claude account, and read-only views of the hub, the unified memory and the documents. The hub
 * key stays here, with root; the panel gets no new group and no access to any file.
 */
import { execFile } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { chmodSync, readFileSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { pathToFileURL } from 'node:url'
import { createClaudeAccount } from '../bridge/claudeAccount.mjs'
import { listDocs, readDoc, readMemory, readSystem } from '../bridge/panelData.mjs'
import { clearStop, modelStateFile } from '../bridge/modelLink.mjs'
import { createUsageStats, usageFile } from '../bridge/usageStats.mjs'

const same = (a, b) => a.length === b.length && timingSafeEqual(a, b)

export function createPanelDoor({ account, key, info = async () => ({}), views = {}, log = () => {} }) {
  if (!key || key.length < 32) throw new Error('panel door: a key of at least 32 characters is required')
  const actions = {
    'GET /status': async () => ({ ...(await account.status()), ...(await info()) }),
    'POST /start': () => account.start(),
    'POST /code': (body) => account.code(body.code),
    'POST /activate': () => account.activate(),
    'POST /cancel': () => account.cancel(),
    'POST /disconnect': () => account.disconnect(),
    'POST /rollback': () => account.rollback(),
    'POST /check': () => account.check(),
    'POST /allow': (body) => account.allow(body.email),
    'POST /disallow': (body) => account.disallow(body.id),
  }
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (!same(Buffer.from(String(req.headers['x-panel-key'] ?? '')), Buffer.from(key))) return send(401, { error: 'unauthorized' })
    const route = `${req.method} ${req.url}`
    let action = Object.hasOwn(actions, route) ? actions[route] : null
    // Reads with a name in the address: only these shapes, the name itself is checked again by the reader.
    const read = !action && req.method === 'GET' && /^\/(hub\/jobs|docs)\/([A-Za-z0-9._-]{1,128})$/.exec(req.url)
    if (read) {
      const view = read[1] === 'docs' ? views.doc : views.job
      if (view) action = async () => {
        const found = await view(read[2])
        if (found) return found
        throw Object.assign(new Error('Не найдено.'), { code: 'not-found', status: 404 })
      }
    }
    for (const name of ['hub', 'memory', 'docs', 'system']) if (!action && route === `GET /${name}` && views[name]) action = views[name]
    if (!action) return send(404, { error: 'not_found' })
    let raw = ''
    for await (const chunk of req) {
      raw += chunk
      if (raw.length > 4096) return send(413, { error: 'too_large' })
    }
    try {
      const result = await action(raw ? JSON.parse(raw) : {})
      if (req.method === 'POST') log(`claude account: ${req.url.slice(1)} done`)
      send(200, result)
    } catch (error) {
      // Only our own messages travel out; anything unexpected stays a generic line.
      const known = typeof error.code === 'string' && Number.isInteger(error.status)
      log(`claude account: ${req.url.slice(1)} failed (${known ? error.code : 'internal'})`)
      send(known ? error.status : 500, known ? { error: error.code, message: error.message } : { error: 'internal', message: 'Внутренняя ошибка службы аккаунта.' })
    }
  })
}

/** One read from the hub with the panel's own key, which gives nothing but these reads. */
export const hubRead = (socketPath, key, path) => new Promise((done, fail) => {
  const req = request({ socketPath, path, method: 'GET', headers: { 'x-jarvis-client': 'panel', 'x-jarvis-key': key }, timeout: 10_000 }, (res) => {
    let body = ''
    res.setEncoding('utf8')
    res.on('data', (c) => { body += c })
    res.on('end', () => {
      if (res.statusCode === 404) return done(null)
      try {
        if (res.statusCode === 200) return done(JSON.parse(body))
      } catch {}
      fail(Object.assign(new Error('Хаб помощников сейчас недоступен.'), { code: 'hub-unavailable', status: 502 }))
    })
  })
  req.on('timeout', () => req.destroy(new Error('timeout')))
  req.on('error', () => fail(Object.assign(new Error('Хаб помощников сейчас недоступен.'), { code: 'hub-unavailable', status: 502 })))
  req.end()
})

async function bridgeHealthy(url, seconds = 60) {
  for (let i = 0; i < seconds; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    try {
      const { model } = await (await fetch(url, { signal: AbortSignal.timeout(3000) })).json()
      if (model?.auth?.found === true && !model.stop) return true
    } catch {}
  }
  return false
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const need = (name) => {
    if (!env[name]) throw new Error(`${name} is not set`)
    return env[name]
  }
  const home = need('HOME')
  const stateFile = modelStateFile(env, home)
  const account = createClaudeAccount({
    bin: need('JARVIS_CLAUDE_ENGINE_BIN'),
    profile: need('JARVIS_CLAUDE_ENGINE_DIR'),
    home,
    allowedFile: need('JARVIS_CLAUDE_ALLOWED_FILE'),
    restart: () => new Promise((done, fail) => execFile('systemctl', ['restart', 'jarvis-bridge'], { timeout: 60_000 }, (e) => (e ? fail(e) : done()))),
    healthy: () => bridgeHealthy(env.JARVIS_BRIDGE_HEALTH_URL || 'http://127.0.0.1:8787/health'),
    // Only a stop about the sign-in itself is answered by a new sign-in; a check by Anthropic stays.
    onSignedIn: () => {
      try {
        if (JSON.parse(readFileSync(stateFile, 'utf8')).stop?.code === 'unauthorized') clearStop({ file: stateFile, reason: 'new sign-in from the panel' })
      } catch {}
    },
    log: console.log,
  })
  const hubSocket = env.JARVIS_HUB_SOCKET || './run/jarvis-agents/hub.sock'
  const hub = (path) => hubRead(hubSocket, readFileSync(need('JARVIS_PANEL_HUB_KEY_FILE'), 'utf8').trim(), path)
  const docs = env.JARVIS_DOCS_DIR || './data/docs'
  const views = {
    hub: () => hub('/api/panel'),
    job: (id) => (/^j-\d{8}-[0-9a-f]{6}$/.test(id) ? hub(`/api/panel/jobs/${id}`) : null),
    memory: async () => readMemory(env.JARVIS_KNOWLEDGE_DB || './data/knowledge.db'),
    docs: async () => ({ docs: listDocs(docs) }),
    doc: async (name) => readDoc(docs, name),
    system: () => readSystem(),
  }
  const socket = need('JARVIS_PANEL_DOOR_SOCKET')
  rmSync(socket, { force: true })
  // The bridge's own health answer (no secrets in it) and the counters it keeps.
  const info = async () => {
    let brain = null
    try {
      brain = (await (await fetch(env.JARVIS_BRIDGE_HEALTH_URL || 'http://127.0.0.1:8787/health', { signal: AbortSignal.timeout(3000) })).json()).model ?? null
    } catch {}
    return { brain, usage: createUsageStats(usageFile(env)).read() }
  }
  createPanelDoor({ account, info, views, key: readFileSync(need('JARVIS_PANEL_DOOR_KEY_FILE'), 'utf8').trim(), log: console.log })
    .listen(socket, () => chmodSync(socket, 0o660))
}
