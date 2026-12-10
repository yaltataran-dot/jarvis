import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const probe = (env) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
  "const m = await import('./agents/gpt.mjs'); console.log(JSON.stringify({ slot: m.gpt.slot, shared: m.SHARES_SIGN_IN_WITH_CODEX }))"],
{ env: { PATH: process.env.PATH, ...env }, cwd: new URL('..', import.meta.url).pathname }).toString())

test('GPT shares the Codex slot by default and with an equal directory; an own directory gives its own slot', () => {
  assert.deepEqual(probe({}), { slot: 'codex', shared: true })
  assert.deepEqual(probe({ CODEX_AGENT_DIR: '/tmp/a', GPT_AGENT_DIR: '/tmp/a' }), { slot: 'codex', shared: true })
  assert.deepEqual(probe({ CODEX_AGENT_DIR: '/tmp/a', GPT_AGENT_DIR: '/tmp/b' }), { slot: 'gpt', shared: false })
})

test('equivalent profile paths use the same GPT and Codex slot', () => {
  assert.deepEqual(probe({ CODEX_AGENT_DIR: './agents/../agents', GPT_AGENT_DIR: './agents/' }), { slot: 'codex', shared: true })
})


test('the tool-disabled GPT run passes only disabled tool settings to Codex', async () => {
  const source = readFileSync(new URL('../agents/gpt.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('  async run(task, ctx = {}) {')
  assert.ok(start >= 0)
  const stop = new Error('stop at spawn')
  let args
  const { run } = runInNewContext('({' + source.slice(start) + ')', {
    HOME: '.', WORK: '.', CWD: '.', BIN: 'codex', join: (...parts) => parts.join('/'),
    acquireProfileLock: () => ({ release() {} }), mkdirSync() {},
    codexInstructionArgs: () => [], taskIsolation: () => [], env: () => ({}),
    policy: () => { throw new Error('connector policy must never be loaded') },
    spawn(_bin, argv) { args = argv; throw stop },
  })
  await assert.rejects(run({ prompt: 'Draft a plan' }, { toolsDisabled: true }), error => error === stop)
  const overrides = args.filter((_, index) => args[index - 1] === '-c')
  assert.deepEqual(Array.from(overrides), [
    'web_search="disabled"', 'features.apps=false', 'features.plugins=false', 'features.shell_tool=false', 'mcp_servers={}',
  ])
})
