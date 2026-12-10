import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DAY_TIMEZONE, isLocalModelId, looksSecret, validateDescriptor, projectHelper } from '../registry.mjs'

const descriptor = {
  id: 'new-helper', label: 'new-helper', connection: { type: 'cli' }, categories: ['text'],
  execution: { mode: 'auto' }, tools: [], security: ['sandboxed'],
  limits: { unit: 'tasks', perDay: 3, timezone: DAY_TIMEZONE }, slot: 'new-helper',
}

// Some hub dependencies are omitted from the helper snapshot. Stub only missing imports.
const root = new URL('../', import.meta.url)
const missing = {
  'agents/claude.mjs': 'export const claude = { id: "claude", title: "Claude", status() {} }',
  'agents/antigravity.mjs': 'export const antigravity = { id: "antigravity", title: "Antigravity", status() {} }',
  ...Object.fromEntries(Object.entries({
    connectorReadiness: ['profileAllows', 'readInstalledApps', 'waitForConnectorTools'],
    connectorGrants: ['classifyTool', 'readGrants', 'writeReceipt'],
    connectorRpc: ['connectorReceipt', 'connectorPayload', 'listConnectorTools', 'withConnectorRpc'],
  }).map(([file, names]) => ['agents/' + file + '.mjs', names.map(name => 'export function ' + name + '() {}').join('\n')])),
  'agents/profileLock.mjs': 'export function acquireProfileLock() {}',
  'agents/limits.mjs': 'export const AUTH_RE = /401/, LIMIT_RE = /429/',
  'hubRules.mjs': 'export const neutralizeRuleMarkers = text => text',
}
const stubs = new Map(Object.entries(missing).map(([file, stub]) => [new URL(file, root).href, stub]))
function withMissingModules() {
  return registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const url = new URL(specifier, context.parentURL)
        if (stubs.has(url.href) && !existsSync(url))
          return { url: 'data:text/javascript,' + encodeURIComponent(stubs.get(url.href)), shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
}

test('descriptor validates connection, codes, mode, daily limit and slot', () => {
  assert.deepEqual(validateDescriptor(descriptor), descriptor)
  for (const [field, value] of Object.entries({
    connection: { type: 'cli', token: 'secret' }, categories: ['task text'], execution: { mode: 'scheduled' },
    tools: ['https://example.invalid'], security: [''], limits: { unit: 'tasks', perDay: -1, timezone: 'UTC' }, slot: null,
  })) assert.throws(() => validateDescriptor({ ...descriptor, [field]: value }), new RegExp(field))
})

test('registerAgent accepts a new adapter with its descriptor and rejects a bad descriptor', async t => {
  const hook = withMissingModules()
  t.after(() => hook.deregister())
  const previous = process.env.HUB_LOCAL_MODELS
  const directory = mkdtempSync(join(process.cwd(), '.registry-models-'))
  process.env.HUB_LOCAL_MODELS = join(directory, 'models.json')
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  writeFileSync(process.env.HUB_LOCAL_MODELS, JSON.stringify(['codex', 'dot', 'qwen', 'qwen'].map(id =>
    ({ id, model: ['gh', 'p_', 'fixture'].join(''), title: ['sk', '-fixture'].join(''), lead: ['text'] }))))
  const warnings = t.mock.method(console, 'warn', () => {})
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_LOCAL_MODELS
    else process.env.HUB_LOCAL_MODELS = previous
  })
  const { byId, registerAgent, unregisterAgent, descriptorOf, LOCAL_MODELS } = await import('../agents/index.mjs')
  assert.deepEqual(LOCAL_MODELS.map(model => model.id), ['qwen'])
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[1]), ['codex', 'dot', 'qwen'])
  const adapter = { id: descriptor.id, descriptor: structuredClone(descriptor), status() {} }
  assert.throws(() => registerAgent({ ...adapter, descriptor: { ...descriptor, id: 'wrong' } }), /descriptor.*id/)
  assert.throws(() => registerAgent({ ...adapter, descriptor: { ...descriptor, label: 'host:1234' } }), /descriptor.*label/)
  assert.equal(byId(adapter.id), null)
  registerAgent(adapter)
  t.after(() => unregisterAgent(adapter.id))
  assert.equal(byId(adapter.id), adapter)
  adapter.descriptor.categories.push('extra')
  assert.deepEqual(descriptorOf(adapter), descriptor)
  assert.equal(descriptorOf(byId('qwen')).label, 'local-model qwen')
  assert.equal(descriptorOf(byId('codex')).limits.timezone, 'UTC')
  assert.equal(descriptorOf(byId('claude')).execution.mode, 'observe')
  assert.equal(descriptorOf(byId('chatgpt')).execution.mode, 'manual')
  assert.ok(descriptorOf(byId('antigravity')).security.includes('region-blocked'))
})

test('projection ignores expired hold without mutating state or returning diagnostics', () => {
  const data = {
    descriptor, reported: { loggedIn: true, token: 'private' },
    storedHold: { kind: 'limit', until: '2026-01-01T00:00:00Z', reason: 'private' },
    load: { activeJobs: 0, leases: 0, slotBusy: true }, now: Date.parse('2026-01-02'),
  }
  const original = structuredClone(data)
  const row = projectHelper(data)
  assert.equal(row.status, 'busy')
  assert.equal(row.hold, null)
  assert.equal(row.limits.subscriptionRemaining, null)
  assert.ok(!JSON.stringify(row).includes('private'))
  assert.deepEqual(data, original)
})

test('rejects unsafe labels, oversized descriptor codes and arbitrary timezones', () => {
  for (const label of ['a'.repeat(41), 'https://host', 'host:80', 'a@host', 'x\n'])
    assert.throws(() => validateDescriptor({ ...descriptor, label }), /label/)
  assert.equal(validateDescriptor({ ...descriptor, label: 'Dot' }).label, 'Dot')
  for (const field of ['categories', 'tools', 'security'])
    assert.throws(() => validateDescriptor({ ...descriptor, [field]: ['a'.repeat(33)] }), new RegExp(field))
  assert.throws(() => validateDescriptor({ ...descriptor, limits: { ...descriptor.limits, timezone: 'Asia/Tokyo' } }), /timezone/)
  assert.throws(() => validateDescriptor({ ...descriptor, limits: { ...descriptor.limits, unit: 'a'.repeat(33) } }), /limits/)
})

test('partial limits list the affected categories and disabled statistics are unavailable', () => {
  const row = projectHelper({
    descriptor: { ...descriptor, categories: ['images', 'code'] },
    reported: { loggedIn: true }, load: { activeJobs: 0, leases: 0, slotBusy: false },
    counters: [{ unit: 'images', perDay: 1, used: 1, timezone: DAY_TIMEZONE }], statsAvailable: false,
  })
  assert.equal(row.status, 'ready')
  assert.deepEqual(row.limits.limitedCategories, ['images'])
  assert.equal(row.limits.daily[0].timezone, 'Europe/Moscow')
  assert.deepEqual(row.stats, { available: false })
})

test('registry rejects token-like labels, IDs and codes and accepts safe local IDs', () => {
  const values = [['sk', '-short'], ['gh', 'p_', 'short'], ['xo', 'x-short'], ['AK', 'IAshort'],
    ['ey', 'Jshort'], ['alpha123', '-beta456']].map(parts => parts.join(''))
  for (const value of values) {
    assert.ok(looksSecret(value))
    assert.ok(!isLocalModelId(value))
    assert.throws(() => validateDescriptor({ ...descriptor, label: value }), /label/)
    for (const field of ['categories', 'tools', 'security'])
      assert.throws(() => validateDescriptor({ ...descriptor, [field]: [value] }), new RegExp(field))
    assert.throws(() => validateDescriptor({ ...descriptor, connection: { type: value } }), /connection/)
    for (const field of ['unit', 'timezone'])
      assert.throws(() => validateDescriptor({ ...descriptor, limits: { ...descriptor.limits, [field]: value } }), /limits/)
  }
  assert.ok(!isLocalModelId(['abcdefghijkl', 'mnop'].join('')))
  const id = 'qwen2-5-7b'
  assert.equal(validateDescriptor({ ...descriptor, id, label: 'local-model ' + id,
    connection: { type: 'local-http' }, slot: 'ollama' }).id, id)
})

test('descriptor IDs and slots use short lowercase codes without secret-like values', () => {
  const boundary = 'a'.repeat(24)
  assert.equal(validateDescriptor({ ...descriptor, id: boundary, label: boundary, slot: boundary }).slot, boundary)
  for (const id of ['a'.repeat(25), 'qwen2.5:7b', 'with_underscore', 'Uppercase', '1agent', 'sk-short']) {
    assert.throws(() => validateDescriptor({ ...descriptor, id, slot: id }), /descriptor.*id/)
    assert.throws(() => validateDescriptor({ ...descriptor, slot: id }), /descriptor.*slot/)
  }
  assert.throws(() => validateDescriptor({ ...descriptor, id: 'qwen2.5:7b', label: 'local-model qwen2.5:7b',
    connection: { type: 'local-http' }, slot: 'ollama' }), /descriptor.*id/)
})
