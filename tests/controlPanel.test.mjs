import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { controlPanelServer } from '../bridge/controlPanel.mjs'

/**
 * The model's panel tool, called the way the model calls it (MCP, in memory), with a stand-in for the page's
 * answer. The page carries the steps out and confirms them (src/lib/panelDrive.ts, tested in panelControl.test.ts);
 * here: what is asked of the page, and that the model gets only what the page says was done.
 */

const connect = async (ask) => {
  const mcp = controlPanelServer(ask)
  const [c, s] = InMemoryTransport.createLinkedPair()
  await mcp.instance.connect(s)
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(c)
  const call = async (args) => {
    try {
      return await client.callTool({ name: 'panel_control', arguments: args })
    } catch (err) {
      return { rejected: true, message: String(err.message) }
    }
  }
  return { client, call }
}
const textOf = (r) => r.content?.map((c) => c.text).join('\n') ?? r.message

test('one tool, always loaded; the steps go to the page in order, as asked', async () => {
  const asked = []
  const { client, call } = await connect(async (kind, args, ms) => {
    asked.push({ kind, args, ms })
    return { type: 'reply', id: 'q1', ok: true, done: [{ kind: 'open', ok: true }, { kind: 'section', ok: true }, { kind: 'close', ok: true }], said: 'Открыл «Статистика» в разделе «Instagram». Вернулся к ядру.' }
  })
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ['panel_control'])
  const steps = [{ action: 'open' }, { action: 'section', section: 'инстаграм', tab: 'статистика' }, { action: 'close' }]
  const r = await call({ steps })
  assert.notEqual(r.isError, true)
  assert.deepEqual(asked, [{ kind: 'panel_control', args: { steps }, ms: 45_000 }])
  const body = JSON.parse(textOf(r))
  assert.equal(body.ok, true)
  assert.equal('type' in body || 'id' in body, false)
  assert.match(body.said, /Вернулся к ядру/)
})

test('what the page could not do is an error for the model, with the page’s own words', async () => {
  const { call } = await connect(async () => ({ ok: false, done: [{ kind: 'open', ok: false, why: 'timeout' }], said: 'Панель управления не ответила, она не открылась. Остальное не выполнял.' }))
  const r = await call({ steps: [{ action: 'open' }, { action: 'close' }] })
  assert.equal(r.isError, true)
  assert.match(textOf(r), /не открылась/)
})

test('no page to ask: nothing was done, and the model is told to say so', async () => {
  const { call } = await connect(async () => {
    throw new Error('the interface is not connected')
  })
  const r = await call({ steps: [{ action: 'open' }] })
  assert.equal(r.isError, true)
  assert.match(textOf(r), /Nothing was done/)
})

test('only its four actions, one to six steps', async () => {
  const { call } = await connect(async () => ({ ok: true }))
  for (const bad of [{ steps: [] }, { steps: [{ action: 'login' }] }, { steps: Array(7).fill({ action: 'open' }) }, { steps: [{ action: 'section', section: 'x'.repeat(81) }] }]) {
    const x = await call(bad)
    assert.equal(x.rejected === true || x.isError === true, true, JSON.stringify(bad).slice(0, 60))
  }
})

test('registered with the bridge’s own servers, allowed without writes, and the persona says to report only what was done', () => {
  const bridge = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8')
  assert.match(bridge, /jarvis_panel: controlPanelServer\(ask\),/)
  assert.match(bridge, /if \(server === 'jarvis_panel'\) return true/)
  assert.match(bridge, /never say «открыл» or «готово» before the tool returned/)
  const src = readFileSync(new URL('../bridge/controlPanel.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.equal(/process\.env|child_process|node:fs|fetch\(|spawn|exec\(/.test(src), false)
})
