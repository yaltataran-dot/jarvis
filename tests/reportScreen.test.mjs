// A finished research report goes to the owner's screen straight from the hub (live 12.12.2026: composing it anew took
// 12-15 s of silence, and the next phrase or sound cancelled it twice).
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { createAgentNotices } from '../bridge/agentNotices.mjs'
import { agentsServer } from '../bridge/agentsHub.mjs'
import { reportBlade, reportHtml } from '../bridge/reportScreen.mjs'

const REPORT = '\nКРАТКО: Канберра.\n\n### Как <выбрали> & когда\n\n- **1908 год** — [Архив](https://example.org/a(1).pdf#page=32)\n\n```\n**не трогать** <script>alert(1)</script>\n```\n| а | б |\n'
const textOf = (html) => html.replace(/^<pre class="hud-copy">\n?/, '').replace(/<\/pre>$/, '')
  .replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const job = (o = {}) => ({ id: 'j-20261212-aaaaaa', type: 'text', agent: 'gpt', research: true, status: 'done', task: 'столица Австралии', answer: REPORT, ...o })

test('the report on screen is the source, character for character, with nothing executable', () => {
  const html = reportHtml(REPORT)
  assert.equal(textOf(html), REPORT)
  assert.ok(html.startsWith('<pre class="hud-copy">\n\n'), 'the parser drops one newline: the report keeps its own')
  assert.doesNotMatch(html, /<script|<a |href=/)
  assert.deepEqual([...new Set([...html.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]))].sort(), ['pre', 'span', 'strong'])
  const blade = reportBlade(job())
  assert.deepEqual([blade.id, blade.kind, blade.hold, blade.size], ['r-j-20261212-aaaaaa', 'markup', 'sticky', 'tall'])
  for (const bad of [job({ status: 'failed' }), job({ answer: '  ' }), job({ answer: null }), job({ id: 'x' })]) assert.equal(reportBlade(bad), null)
})

const page = () => {
  const frames = []
  return { frames, readyState: 1, send: (s) => frames.push(JSON.parse(s)) }
}
const hubWith = (jobs, { detail } = {}) => ({
  call: async (_method, path) => {
    if (path.startsWith('/api/graphs')) return { ok: true, body: { graphs: [] } }
    if (path.includes('?')) return { ok: true, body: { jobs } }
    if (path.endsWith('/announced')) return { ok: true }
    return detail ? detail() : { ok: true, body: jobs.find((j) => path.endsWith(j.id)) }
  },
})

test("a finished research report reaches the owner's page before the notice, and only the owner's", async () => {
  const notices = createAgentNotices({ hub: hubWith([job()]) })
  const owner = page(), other = page()
  notices.attach(owner, { owner: true })
  notices.attach(other)
  await notices.look()
  assert.deepEqual(owner.frames.map((f) => f.type), ['blade', 'notice'])
  assert.equal(textOf(owner.frames[0].blade.html), REPORT)
  assert.deepEqual(other.frames, [], 'neither the report nor its summary')
  await notices.look()
  assert.equal(owner.frames.length, 2, 'once per connection')
  const reloaded = page()
  notices.attach(reloaded, { owner: true })
  assert.deepEqual(reloaded.frames.map((f) => f.type), ['blade', 'notice'], 'still there after a reload, until told')
})

test('a report the hub could not give yet is asked again, and the notice does not wait for ever', async () => {
  const listed = job({ answer: undefined })
  let fails = 2
  const owner = page()
  const notices = createAgentNotices({ hub: hubWith([listed], { detail: () => (fails-- > 0 ? { ok: false, status: 503 } : { ok: true, body: job() }) }), logError: () => {} })
  notices.attach(owner, { owner: true })
  await notices.look()
  await notices.look()
  assert.equal(owner.frames.length, 0)
  await notices.look()
  assert.deepEqual(owner.frames.map((f) => f.type), ['blade', 'notice'])
  const late = page()
  const broken = createAgentNotices({ hub: hubWith([listed], { detail: () => ({ ok: false, status: 503 }) }), logError: () => {} })
  broken.attach(late, { owner: true })
  for (let i = 0; i < 3; i++) await broken.look()
  assert.deepEqual(late.frames.map((f) => f.type), ['notice'])
})

test('«покажи отчёт» shows the same text from the hub; no screen, no tool', async () => {
  const shown = []
  const jobs = [job({ id: 'j-20261212-000001', finishedAt: '2026-12-12T01:00:00Z', answer: 'старый' }), job({ finishedAt: '2026-12-12T02:00:00Z' })]
  const tools = agentsServer(hubWith(jobs), null, { screen: (blade) => shown.push(blade) > 0 }).instance._registeredTools
  const out = (await tools.agent_show_report.handler({}, {})).content[0].text
  assert.match(out, /"shown": true/)
  assert.doesNotMatch(out, /Канберра/, 'the model gets no text to retype')
  assert.equal(shown[0].id, 'r-j-20261212-aaaaaa')
  assert.equal(textOf(shown[0].html), REPORT)
  assert.equal(agentsServer(hubWith(jobs), null).instance._registeredTools.agent_show_report, undefined)
})

test('a new phrase, and so any sound taken for one, leaves the report on screen', async (t) => {
  const vite = await createServer({ configFile: false, root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'silent', server: { middlewareMode: true, hmr: false, watch: null } })
  t.after(() => vite.close())
  // the store reads the address bar once at load: a bare page is enough
  globalThis.window = { location: { search: '', hostname: 'localhost' }, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {} }
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  t.after(() => { delete globalThis.window; delete globalThis.localStorage })
  const { useStore } = await vite.ssrLoadModule('/src/store.ts')
  const s = useStore.getState()
  s.pushBlade(reportBlade(job()))
  s.pushBlade({ id: 'turn-1', title: 'прошлый ответ', kind: 'markup', html: '<p>x</p>', hold: 'turn' })
  s.clearBlades() // what the page does when the next question starts (App.tsx)
  assert.deepEqual(useStore.getState().blades.map((b) => b.id), ['r-j-20261212-aaaaaa'])
})
