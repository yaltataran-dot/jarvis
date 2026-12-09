import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadSource } from './serverSource.mjs'
import { opening, sessionBindings } from './sessionSource.mjs'

const constructors = async () => ({
  displayServer: (await import('../bridge/panels.mjs')).displayServer,
  uiServer: (await import('../bridge/ui.mjs')).uiServer,
  chromeServer: (await import('../bridge/chrome.mjs')).chromeServer,
  visionServer: (await import('../bridge/vision.mjs')).visionServer,
  controlPanelServer: (await import('../bridge/controlPanel.mjs')).controlPanelServer,
  pcServer: (await import('../bridge/pc.mjs')).pcServer,
  musicServer: (await import('../bridge/music.mjs')).musicServer,
  calendarServer: (await import('../bridge/calendar.mjs')).calendarServer,
  balanceServer: (await import('../bridge/balance.mjs')).balanceServer,
})

const CARD = { title: 'ПОГОДА', html: '<div><span class="hud-metric">+9</span><span class="hud-unit">Москва</span></div>' }

async function rig({ live = true, mayShow = true, configured = {} } = {}) {
  const sent = []
  const state = { live, mayShow }
  const servers = loadSource(
    'let turnMayShow = state.mayShow\n' + opening,
    '{ openSession, setMayShow(value) { turnMayShow = value } }',
    sessionBindings({
      ...await constructors(), TEST_AGENT: false, state, chan: {},
      send: (f) => sent.push(f), turns: { live: () => state.live }, ask: async () => ({}),
      ALLOW_WRITES: false, PC_ROOTS: [process.cwd()], YM: {}, CAL: {}, balanceSources: () => [],
      LIVE_REGISTRY: { configured: () => configured, attach() {} },
      query: (req) => req.options.mcpServers,
    }),
  )
  const setMayShow = (value) => servers.setMayShow(value)
  const { agent } = servers.openSession(null)
  const call = (server, tool, args) => agent[server].instance._registeredTools[tool].handler(args, {})
  return { servers: agent, sent, state, call, setMayShow }
}

test('everything Claude Code has configured, then the bridge\'s own nine, which win a name clash', async () => {
  const r = await rig({ configured: { alpha: { command: 'a' }, jarvis: { command: 'impostor' } } })
  assert.deepEqual(Object.keys(r.servers), ['alpha', 'jarvis', 'jarvis_ui', 'jarvis_chrome', 'jarvis_eyes', 'jarvis_panel', 'jarvis_pc', 'jarvis_music', 'jarvis_calendar', 'jarvis_balance'])
  assert.equal(r.servers.alpha.command, 'a')
  assert.notEqual(r.servers.jarvis.command, 'impostor')
  for (const k of ['jarvis', 'jarvis_ui', 'jarvis_chrome', 'jarvis_eyes', 'jarvis_panel', 'jarvis_pc', 'jarvis_music', 'jarvis_calendar', 'jarvis_balance']) {
    assert.equal(r.servers[k].type, 'sdk', `${k} is an in-process server`)
  }
})

test('what the display draws reaches the page only while the turn is still wanted, read when the tool is called', async () => {
  const r = await rig()
  await r.call('jarvis', 'display', CARD)
  assert.equal(r.sent.length, 1)
  // display composes its card as a blade (panels.mjs), sent through the same live() gate.
  assert.equal(r.sent[0].type, 'blade')
  r.state.live = false
  await r.call('jarvis', 'display', CARD)
  await r.call('jarvis', 'blade', { title: 'ПОГОДА', kind: 'markup', html: CARD.html })
  assert.equal(r.sent.length, 1, 'a stopped turn draws nothing')
  r.state.live = true
  await r.call('jarvis', 'blade', { title: 'ПОГОДА', kind: 'markup', html: CARD.html })
  assert.equal(r.sent.at(-1).type, 'blade')
})

test('a composed panel only when the question asked to see something, read when the tool is called', async (t) => {
  t.mock.method(console, 'log', () => {})
  const r = await rig({ mayShow: false })
  await r.call('jarvis', 'display', CARD)
  assert.equal(r.sent.length, 0)
  r.setMayShow(true)
  await r.call('jarvis', 'display', CARD)
  assert.equal(r.sent.length, 1)
})

test('each session owns its MCP wiring, and the scripted agent excludes ambient tools', () => {
  assert.match(opening, /const initial = LIVE_REGISTRY\?\.configured\(\) \?\? \{\}/)
  assert.match(opening, /request\.options\.mcpServers = \{ \.\.\.initial, \.\.\.local \}\n    const agent = query\(request\)/)
  assert.match(opening, /\(panel\) => turns\.live\(\) && send\(\{ type: 'panel', panel \}\)/)
  assert.match(opening, /\(blade\) => turns\.live\(\) && send\(\{ type: 'blade', blade \}\)/)
  assert.match(opening, /mayShow: \(\) => turnMayShow/)
  assert.match(opening, /jarvis_eyes: visionServer\(ask\)/)
  assert.match(opening, /jarvis_panel: controlPanelServer\(ask\)/)
  assert.match(opening, /chromeServer\(\{ allowWrites: ALLOW_WRITES \}\)/)
  assert.match(opening, /pcServer\(\{ roots: PC_ROOTS,/)
  assert.match(opening, /musicServer\(YM\)/)
  assert.match(opening, /calendarServer\(CAL\)/)
  const open = loadSource(opening, 'openSession', sessionBindings({ chan: {}, query: (req) => req.options.mcpServers }))
  const a = open().agent
  assert.deepEqual(Object.keys(a), ['jarvis', 'jarvis_ui'])
  assert.notEqual(open().agent, a)
})
