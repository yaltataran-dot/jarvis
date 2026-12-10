import { createToolBadge } from '../bridge/toolBadge.mjs'
import { test } from 'node:test'
import { createRequire as __cr } from 'node:module'
// Two tests below load the browser adapter, which needs playwright-core (npm ci in browser/); without it they are skipped, not failed.
const skipNoBrowser = (() => { try { __cr(new URL('../browser/package.json', import.meta.url))('playwright-core'); return false } catch { return 'needs playwright-core (run npm ci in browser/)' } })()
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { VZ_SAID, isVzPersonalTurn, persistSessions, vzTurnKeep } from '../bridge/vzPrivacy.mjs'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { createAutoLearner } from '../bridge/autolearn.mjs'
import { carryOverNote } from '../bridge/carryOver.mjs'
import { turnFailureLog } from '../bridge/failures.mjs'

/**
 * Where a dispatcher answer could be kept, with invented markers: none may survive in what is stored. The model may see
 * the names for the question in front of it; transcripts, memory, autolearn, logs and errors may not keep them, and the
 * phone may not reach the model at all.
 */

const CLIENT = 'TEST_CLIENT_7391'
const DRIVER = 'TEST_DRIVER_4826'
const PHONE = '+70000001234'
const TOKEN = 'TEST_TOKEN_ABC123'
// The bare tail «1234» is checked only where no timestamp or binary page can hold it by chance (the adapter test).
const MARKERS = [CLIENT, DRIVER, PHONE, '0000001234', TOKEN]
const found = (s) => MARKERS.filter((m) => String(s).includes(m))
const VZ = 'mcp__jarvis_vse_zakazy__vz_detail'

test('vzPrivacy: transcripts off only while the browser reads people; dispatcher turns are known by their tools', () => {
  assert.equal(persistSessions({}), true, 'flag off: nothing changes')
  assert.equal(persistSessions({ JARVIS_VZ_BROWSER: '0' }), true)
  assert.equal(persistSessions({ JARVIS_VZ_BROWSER: '1' }), false)
  for (const t of ['vz_detail', 'vz_find', 'vz_account']) assert.equal(isVzPersonalTurn([`mcp__jarvis_vse_zakazy__${t}`]), true, t)
  for (const t of ['mcp__jarvis_vse_zakazy__vz_count', 'mcp__jarvis_vse_zakazy__vz_stats', 'WebSearch']) assert.equal(isVzPersonalTurn([t]), false, t)
  assert.deepEqual(vzTurnKeep([VZ]), { personal: true, keepAnswer: false, keepRequest: false, learn: false })
  assert.deepEqual(vzTurnKeep(['WebSearch']), { personal: false, keepAnswer: true, keepRequest: true, learn: true })
})

test('server.mjs is wired to it: one persistSession in the session options, and the memory block keeps nothing of such a turn', () => {
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /import \{ persistSessions, trialRun, vzTurnKeep, VZ_SAID \} from '\.\/vzPrivacy\.mjs'/)
  // openSession is a block now (it picks the profile's options first), still with one query() in it
  const open = src.slice(src.indexOf('const openSession = (resume) => {'), src.indexOf('const startSession'))
  // the options are built as `request` and handed to the one query(request)
  assert.equal((open.match(/\bquery\(request\)/g) ?? []).length, 1, 'one query() in openSession')
  assert.equal((open.match(/persistSession: persistSessions\(\),/g) ?? []).length, 1, 'in the options of the one query()')
  assert.equal((src.match(/persistSession:/g) ?? []).length, 1, 'set in one place only')
  assert.match(src, /const keep = vzTurnKeep\(turnTools, \{ sticky: vzSession \}\)/)
  assert.match(src, /said = keep\.keepAnswer \? answerExcerpt\(msg\.result\) : VZ_SAID/)
  assert.match(src, /if \(keep\.learn\) AUTOLEARN\?\.enqueue\(/)
  assert.match(src, /lastAsked = memTurn\.learned \|\| keep\.personal \?/)
  assert.match(src, /if \(!keep\.keepRequest && memTurn\.episodeId !== null\) \{\n\s+try \{\n\s+MEMORY\.episodes\.remove\(memTurn\.episodeId\)/)
  assert.equal((src.match(/AUTOLEARN\?\.enqueue\(/g) ?? []).length, 1, 'no other way into autolearn')
})

test('memory and autolearn (real modules, a scratch knowledge file): a dispatcher turn leaves no marker, in rows or in the file', () => {
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-vzpriv-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  const queued = []
  const auto = createAutoLearner({ mem, retryMs: [0], later: () => {} })
  const enqueue = (x) => queued.push(x)
  try {
    // The question names a person; the answer would too. This is the server's sequence for an ok turn.
    const text = `Мы всегда работаем с клиентом ${CLIENT}, его водитель ${DRIVER}, телефон ${PHONE}`
    const asked = mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: text, detail: '' })
    const keep = vzTurnKeep([VZ])
    const said = keep.keepAnswer ? `Водитель ${DRIVER}, клиент ${CLIENT}` : VZ_SAID
    mem.episodes.add({ project: 'yug-transfer', kind: 'result', summary: said, detail: 'answered in 3 s', signature: '', outcome: 'ok' })
    if (keep.learn) enqueue({ project: 'yug-transfer', text })
    if (!keep.keepRequest) mem.episodes.remove(asked.id)
    assert.deepEqual(queued, [], 'autolearn is not given it')
    assert.equal(auto.recover({ withinMs: 3600_000 }), 0, 'recover() finds no request to re-read')
    const rows = JSON.stringify(mem.episodes.recent({ limit: 50 }))
    assert.deepEqual(found(rows), [], 'no marker in any episode')
    assert.match(rows, /личные сведения не сохраняются/)
    // The next session is told where things were from these episodes: nothing of the turn reaches it.
    const carried = carryOverNote(mem, 'yug-transfer', 'ru', { question: `что с ${CLIENT}?` }) ?? ''
    assert.deepEqual(found(carried), [], 'carry-over into the next session')

    // A FAILED dispatcher turn: the request goes too, and the lesson names tools and codes only (the server's error path).
    const asked2 = mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: `водитель ${DRIVER} и ${PHONE}?`, detail: '' })
    const keep2 = vzTurnKeep([VZ])
    mem.episodes.add({ project: 'yug-transfer', kind: 'error', summary: 'turn:error_during_execution:none', signature: 'turn:error_during_execution:none', outcome: 'failed' })
    mem.lessons.record({ project: 'yug-transfer', signature: 'turn:error_during_execution:none', problem: 'Ход не выполнен: turn:error_during_execution:none', conditions: `api_status=none api_error=none tools=${VZ}` })
    if (!keep2.keepRequest) mem.episodes.remove(asked2.id)
    assert.deepEqual(found(JSON.stringify(mem.episodes.recent({ limit: 50 }))), [], 'failed turn: no marker in episodes')
    assert.equal(auto.recover({ withinMs: 3600_000 }), 0)
  } finally {
    kb.close()
  }
  const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('latin1') + readFileSync(join(dir, f)).toString('utf8')).join('')
  rmSync(dir, { recursive: true, force: true })
  assert.deepEqual(found(bytes), [], 'no marker left in the database file either (deleted rows can linger in free pages)')
})

// The browser source with invented values.
const el = (t, v) => `<div class="product__col_el"><p class="product__col_title">${t}</p><p class="product__col_text">${v}</p></div>`
const col = (title, rows) => `<div class="product__col"><div class="page__subtitle product__col_name">${title}</div><div class="product__col_grid">${rows.join('')}</div></div>`
const card = (no) => `<!doctype html><html><body><a href="/logout">x</a><div class="product__top"><div class="product__status"><p>Статус:</p><span>Завершен</span></div></div>
<div class="product__info_content active">${col('Общая информация', [el('Тариф', 'Стандарт'), el('Способ оплаты', 'Наличные')])}
${col('Информация о клиенте', [el('Номер телефона', PHONE), el('ФИО клиента', CLIENT)])}${col('Информация о водителе', [el('ФИО', DRIVER), el('Номер телефона', '+70000005678')])}
${col('Другое', [el('Номер заказа', `№${no}`), el('Комментарий', TOKEN)])}</div><div class="product__info_content"></div></body></html>`
const browser = (pages) => ({ read: async (p) => pages[p] ?? { state: 'login_required', html: '' } })
const ON = { JARVIS_VZ_BROWSER: '1' }

test('the browser adapter: names for the question at hand, no phone (not even its tail), no token; an error carries nothing', { skip: skipNoBrowser }, async () => {
  const { createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const { vzDetail } = await import('../bridge/vseZakazyOrch.mjs')
  const orch = createBrowserOrch({ browser: browser({ '/?p=5': { state: 'ok', html: card('5') } }), env: ON, now: () => Date.parse('2026-10-28T15:00:00Z') })
  const r = await orch.call('GET', '/vz/order/5/detail')
  assert.equal(r.body.record.phone, null)
  assert.equal(r.body.record.clientName, CLIENT)
  assert.equal(r.body.record.driverName, DRIVER)
  const out = JSON.stringify(r)
  assert.deepEqual(found(out).filter((m) => m !== CLIENT && m !== DRIVER), [])
  assert.ok(!out.includes('5678'), 'nor the driver phone')
  assert.ok(!out.replace(/"fetchedAt":"[^"]*"|"at":"[^"]*"/g, '').includes('1234'), 'not even the client phone tail')
  const t = (await vzDetail(orch, { id: '5' })).content[0].text
  assert.deepEqual(found(t).filter((m) => m !== CLIENT && m !== DRIVER), [])
  assert.ok(!t.replace(/"fetchedAt": "[^"]*"|"at": "[^"]*"/g, '').includes('1234'))
  assert.match(t, /телефона в ответах нет/)
  const boom = await createBrowserOrch({ browser: { read: async () => { throw new Error(`at /product/x/ ${CLIENT} ${DRIVER} ${PHONE} ${TOKEN}`) } }, env: ON }).call('GET', '/vz/order/5/detail')
  assert.deepEqual(found(JSON.stringify(boom)), [])
})

test('vz_sources says what the page really gives: driver, client, payment — no phone, no created/taken dates', { skip: skipNoBrowser }, async () => {
  const { composeOrch, createBrowserOrch } = await import('../browser/orchAdapter.mjs')
  const { vzSources } = await import('../bridge/vseZakazyOrch.mjs')
  const panel = { call: async (m, p) => (p.startsWith('/vz/orders') ? { ok: true, status: 200, body: { orders: [{ id: '1' }], total: 1 } } : { ok: true, status: 200, body: { updatedAt: 'x' } }) }
  const orch = composeOrch(panel, createBrowserOrch({ browser: browser({}), env: ON }))
  const src = JSON.parse((await vzSources(orch)).content[0].text)
  const av = Object.fromEntries(src.categories.map((c) => [c.category, c.available]))
  assert.deepEqual([av.driver, av.client, av.payment], [true, true, true])
  assert.deepEqual([av.phone, av.created, av.taken], [false, false, false])
})

test('journals: a failed turn is logged by codes and lengths, never by its words; tool lines carry names only', () => {
  const line = turnFailureLog({
    seconds: 3,
    result: { subtype: 'error_during_execution', is_error: true, result: `Водитель ${DRIVER}, клиент ${CLIENT}, ${PHONE}`, errors: [`tool said ${TOKEN} ${CLIENT}`] },
    tools: [VZ],
  })
  assert.deepEqual(found(line), [])
  assert.match(line, /chars, not logged/)
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /console\.log\(`\[jarvis\] tool \$\{toolName\} -> \$\{ok \? 'allow' : 'deny'\}`\)/, 'a tool is logged by name and decision')
  // the end of a turn is logged in turnResult.mjs (moved out of server.mjs), still by seconds and tool names only
  const result = readFileSync(new URL('../bridge/turnResult.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(result, /`\[jarvis\] turn ok in \$\{seconds\(\)\} s` \+\n\s+\(tools\.length \? ` · tools: \$\{tools\.join\(', '\)\}` : ''\)/)
  assert.match(src, /outcomeOf\(msg, \{[\s\S]{0,200}seconds: turnSeconds, tools: turnTools,/, 'server.mjs hands it the seconds and the tool names')
})

// ── a follow-up in the same session: the details are in the model's context though the tool is not called again ──
test('a later turn of a session that read people keeps nothing either; without the guard it would (control)', async () => {
  const { detect, propose } = await import('../bridge/learn.mjs')
  const C = 'TEST_CLIENT_MARKER_731'
  const P = 'TEST_PHONE_MARKER_842'
  const M = [C, P]
  const hit = (s) => M.filter((m) => String(s).includes(m))
  assert.equal(vzTurnKeep(['mcp__jarvis_vse_zakazy__vz_count'], { sticky: true }).personal, true)
  assert.equal(vzTurnKeep(['mcp__jarvis_vse_zakazy__vz_count']).personal, false, 'not sticky: an ordinary turn')

  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /let vzSession = false\n/)
  assert.match(src, /carryPending = !resume\n\s+vzSession = false\n/, 'a new agent session starts clean')
  assert.match(src, /const keep = vzTurnKeep\(turnTools, \{ sticky: vzSession \}\)\n\s+if \(keep\.personal\) vzSession = true/)
  assert.match(src, /const \{ learned, captured \} = vzSession \? \{ learned: \{ action: 'none' \}, captured: null \} : trialRun\(KNOWLEDGE\.kb, \(\) => words\(shadow, true\)\)\n/, 'in such a session the words are not even tried')

  /** The server's turn, start to end, on real memory/learn/autolearn modules (a scratch knowledge file). */
  const session = (guarded) => {
    const dir = mkdtempSync(join(process.cwd(), 'jarvis-vzsticky-'))
    const kb = openKnowledge({ dir })
    const mem = createMemory(kb)
    const queued = []
    let vzSession = false
    const turn = (text, tools, answer) => {
      const sticky = guarded && vzSession
      const learned = sticky && detect(text)?.type !== 'remember' ? { action: 'none' } : propose(mem, text, { project: 'yug-transfer', lastQuestion: '' })
      const asked = mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: text, detail: '' })
      const keep = guarded ? vzTurnKeep(tools, { sticky: vzSession }) : { personal: false, keepAnswer: true, keepRequest: true, learn: true }
      if (keep.personal) vzSession = true
      mem.episodes.add({ project: 'yug-transfer', kind: 'result', summary: keep.keepAnswer ? answer : VZ_SAID, detail: '', signature: '', outcome: 'ok' })
      if (keep.learn) queued.push(text)
      if (!keep.keepRequest) mem.episodes.remove(asked.id)
      return learned
    }
    turn('кто водитель заказа 5?', [VZ], `Водитель ${DRIVER}, клиент ${C}`)
    turn(`а у ${C} ещё заказы есть? и его телефон ${P}`, ['mcp__jarvis_vse_zakazy__vz_count'], `У ${C} три заказа`)
    turn(`нет, правильно: клиент ${C}`, [], 'Понял')
    const stored = JSON.stringify([mem.episodes.recent({ limit: 100 }), kb.list({ limit: 100 }), queued, carryOverNote(mem, 'yug-transfer', 'ru', { question: C }) ?? ''])
    kb.close()
    const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('utf8')).join('')
    rmSync(dir, { recursive: true, force: true })
    return { stored, bytes }
  }
  const open = session(false)
  assert.ok(hit(open.stored).length > 0, 'control: without the guard the follow-up does leave the markers behind')
  const safe = session(true)
  assert.deepEqual(hit(safe.stored), [], 'guarded: episodes, knowledge candidates, autolearn queue, carry-over')
  assert.deepEqual(hit(safe.bytes), [], 'guarded: nothing in the database file')
})

test('a VZ turn keeps nothing of the words, not even an explicit «запомни»: the end of the turn makes them only when no VZ tool was announced', () => {
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /if \(keep\.keepRequest\) \{\n[^\n]*\n\s+memTurn\.episodeId = remember\(memTurn\.request\)\?\.id \?\? null\n\s+try \{\n\s+const factOffered = factProposal && outcome\.kind === 'ok' && readBack\(factProposal\.content, msg\.result \?\? '', factProposal\.subject\)\n\s+const made = memTurn\.words\(factOffered \? factProposal : null\)/)
  assert.match(src, /words: \(fact = null\) => words\(savePending, false, fact\)/, 'at the end, on the real pending save')
  assert.doesNotMatch(src, /detect\(text\)/, 'no exception for «запомни» any more')
})

// ── the four cases of the owner's brief, on the server's own sequence and real memory modules ──
// turnTools holds names WITHOUT «mcp__» (announceTool strips it), and is filled on the tool_use, before any result.
test('turnTools as the server fills it: the bare name counts, and a tool that failed or was refused still counts', () => {
  for (const t of ['jarvis_vse_zakazy__vz_detail', 'jarvis_vse_zakazy__vz_find', 'jarvis_vse_zakazy__vz_account']) assert.equal(vzTurnKeep([t]).personal, true, t)
  assert.equal(vzTurnKeep(['jarvis_vse_zakazy__vz_count', 'WebSearch']).personal, false)
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /createToolBadge\(\{\n\s+decideTool,\n\s+show: [^\n]+\n\s+called: \(name\) => turnTools\.push\(name\),/)
  const tools = []
  const badge = createToolBadge({
    called: (name) => tools.push(name),
    decideTool: () => {
      assert.deepEqual(tools, ['jarvis_vse_zakazy__vz_detail'])
      return false
    },
    show: () => assert.fail('refused tool shown'),
  })
  badge.announceTool('id', 'mcp__jarvis_vse_zakazy__vz_detail')
  badge.settleTool('id', true)
  assert.equal(vzTurnKeep(tools).personal, true)
  assert.match(src, /announceTool\(ev\.content_block\.id, ev\.content_block\.name\)/)
  assert.match(src, /announceTool\(block\.id, block\.name\)/)
  assert.equal((src.match(/announceTool\(/g) ?? []).length, 2, 'called from the stream path and the whole-message path, nowhere else')
})

test('four cases: vz_detail turn · its follow-up · an independent session · a failing tool — on real memory/learn modules', async () => {
  const { detect, propose } = await import('../bridge/learn.mjs')
  const C = 'TEST_CLIENT_MARKER_731'
  const P = 'TEST_PHONE_MARKER_842'
  const VZT = 'jarvis_vse_zakazy__vz_detail'
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-vzcases-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  const queued = []
  let vzSession = false
  const newSession = () => { vzSession = false } // startSession
  /** One turn as the server runs it: start (learn), request episode, end (keep, result/error, autolearn, removal). */
  const turn = (text, tools, { answer = 'ок', failed = false } = {}) => {
    const learned = vzSession && detect(text)?.type !== 'remember' ? { action: 'none' } : propose(mem, text, { project: 'yug-transfer', lastQuestion: '' })
    const asked = mem.episodes.add({ project: 'yug-transfer', kind: 'request', summary: text, detail: '' })
    const keep = vzTurnKeep(tools, { sticky: vzSession })
    if (keep.personal) vzSession = true
    if (!failed) {
      mem.episodes.add({ project: 'yug-transfer', kind: 'result', summary: keep.keepAnswer ? answer : VZ_SAID, detail: '', signature: '', outcome: 'ok' })
      if (keep.learn) queued.push(text)
    } else {
      mem.episodes.add({ project: 'yug-transfer', kind: 'error', summary: 'turn:error_during_execution:none', signature: 'turn:error_during_execution:none', outcome: 'failed' })
    }
    if (!keep.keepRequest) mem.episodes.remove(asked.id)
    return learned
  }
  const stored = () => JSON.stringify([mem.episodes.recent({ limit: 200 }), kb.list({ limit: 200 }), queued])
  try {
    // 1. a vz_detail turn
    turn(`кто клиент заказа 5? ${C}`, [VZT], { answer: `Клиент ${C}, телефон ${P}` })
    assert.ok(!stored().includes(C) && !stored().includes(P), 'case 1: vz_detail turn keeps no marker')
    // 2. its follow-up, no VZ tool
    turn(`а у ${C} сколько заказов? ${P}`, [], { answer: `У ${C} три` })
    turn(`нет, правильно: клиент ${C}`, [])
    assert.ok(!stored().includes(C) && !stored().includes(P), 'case 2: follow-up turns keep no marker')
    // 4. a failing VZ tool in a fresh session: the call is recorded on its tool_use, so the turn and its follow-up keep nothing
    newSession()
    turn(`водитель заказа 6? ${C}`, [VZT], { failed: true })
    turn(`ну а ${C}? ${P}`, [], { answer: `${C}` })
    assert.ok(!stored().includes(C) && !stored().includes(P), 'case 4: a failed tool and its follow-up keep no marker')
    // 3. an independent session with no VZ: kept as before
    newSession()
    const ORD = 'TEST_ORDINARY_MARKER_555'
    turn(`какая погода в городе ${ORD}?`, ['WebSearch'], { answer: `В ${ORD} солнечно` })
    const s = stored()
    assert.ok(s.includes(`какая погода в городе ${ORD}?`), 'case 3: the question is kept')
    assert.ok(s.includes(`В ${ORD} солнечно`), 'case 3: the answer is kept')
    assert.ok(queued.includes(`какая погода в городе ${ORD}?`), 'case 3: autolearn gets it')
    assert.ok(!s.includes(C) && !s.includes(P), 'and nothing of the VZ sessions came back')
  } finally {
    kb.close()
  }
  const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('utf8')).join('')
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!bytes.includes(C) && !bytes.includes(P), 'no marker in the database file')
  assert.ok(bytes.includes('TEST_ORDINARY_MARKER_555'), 'the ordinary turn is in the file, as before')
})

// ── the FIRST turn: the user's words are read at its start, before anyone knows it will call a VZ tool ──
const FT = 'TEST_CLIENT_MARKER_FIRST_TURN'
const VZT = 'jarvis_vse_zakazy__vz_detail'
/** The words that write at the start of a turn: a correction (knowledge), a next step (tasks), a «запомни» (knowledge + a «да» waiting). */
const WORDS = (m) => [`не Иванов, а ${m}`, `следующий шаг по юг-трансферу: позвонить ${m}`, `запомни, что ${m} — постоянный клиент`]

/** The server's turn on real knowledge/memory/learn/capture modules: start() as the turn start, end() as the turn end. */
async function turnBench() {
  const { propose } = await import('../bridge/learn.mjs')
  const { createPending, offerRemember, step } = await import('../bridge/memoryCapture.mjs')
  const { trialRun } = await import('../bridge/vzPrivacy.mjs')
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-vzbuf-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  const deps = { kb, mem }
  const savePending = createPending()
  const queued = []
  let vzSession = false
  const ctx = { project: 'yug-transfer', lastQuestion: 'кто клиент заказа 5?', lastAnswer: 'Клиент Иванов', lastProject: 'yug-transfer', lastAt: Date.now() - 5000 }
  const start = (text, { direct = false } = {}) => {
    const words = (pending) => {
      const learned = propose(mem, text, ctx)
      const captured = step(deps, pending, text)
      const offered = !pending.peek() && offerRemember(pending, learned)
      return { learned, captured, offered }
    }
    const request = { project: 'yug-transfer', kind: 'request', summary: text, detail: '' }
    if (direct) {
      // The release before this fix: the words and the question written at the start.
      const made = words(savePending)
      mem.episodes.add(request)
      return { text, request, direct: true, tried: made }
    }
    const shadow = createPending()
    if (savePending.peek()) shadow.offer(savePending.peek())
    const tried = vzSession ? { learned: { action: 'none' }, captured: null } : trialRun(kb, () => words(shadow))
    return { text, request, words: () => words(savePending), tried }
  }
  const end = (t, tools, answer = 'ок') => {
    const keep = vzTurnKeep(tools, { sticky: vzSession })
    if (keep.personal) vzSession = true
    if (!t.direct && keep.keepRequest) {
      mem.episodes.add(t.request)
      t.words()
    }
    mem.episodes.add({ project: 'yug-transfer', kind: 'result', summary: keep.keepAnswer ? answer : VZ_SAID, detail: '', signature: '', outcome: 'ok' })
    if (keep.learn) queued.push(t.text)
    return keep
  }
  const stored = () => JSON.stringify([mem.episodes.recent({ limit: 200 }), kb.list({ limit: 200 }), mem.tasks.list({ open: true, limit: 50 }), queued, savePending.peek() ?? null])
  const close = () => {
    kb.close()
    const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('utf8')).join('')
    rmSync(dir, { recursive: true, force: true })
    return bytes
  }
  return { start, end, stored, close, kb, mem, waiting: () => Boolean(savePending.peek()) }
}

test('first turn, control: written at the start (the release before this fix), the words of a vz_detail turn stay', async () => {
  const b = await turnBench()
  for (const w of WORDS(FT)) b.end(b.start(w, { direct: true }), [VZT])
  assert.ok(b.stored().includes(FT), 'the leak, reproduced: knowledge, tasks or the question hold the marker')
  b.close()
})

test('first turn, buffered: nothing is written before the turn ends, and nothing after it once a VZ tool was announced', async () => {
  for (const w of WORDS(FT)) {
    const b = await turnBench()
    const t = b.start(w)
    assert.ok(t.tried.learned.action !== 'none' || (t.tried.captured && t.tried.captured.action !== 'none'), `the trial says truthfully what «${w.slice(0, 20)}…» would make`)
    assert.ok(!b.stored().includes(FT), `before the end of the turn nothing is written (${w.slice(0, 20)}…)`)
    b.end(t, [VZT], `Клиент ${FT}`)
    assert.ok(!b.stored().includes(FT), `after a vz_detail turn: no marker in episodes, knowledge, tasks, autolearn or the waiting «да» (${w.slice(0, 20)}…)`)
    assert.ok(!b.close().includes(FT), 'nor in the database file')
  }
})

test('first turn, a VZ tool that failed or was refused: it was announced, so the turn keeps nothing all the same', async () => {
  // announceTool records the tool on its tool_use, before the permission and the result (test «turnTools as the server fills it»).
  for (const tool of ['jarvis_vse_zakazy__vz_detail', 'jarvis_vse_zakazy__vz_account', 'jarvis_vse_zakazy__vz_find']) {
    const b = await turnBench()
    for (const w of WORDS(FT)) b.end(b.start(w), [tool], 'Ошибка инструмента')
    assert.ok(!b.stored().includes(FT), tool)
    assert.ok(!b.close().includes(FT), tool)
  }
})

test('an ordinary session as before: the words are written at the end of the turn, all of them', async () => {
  const ORD = 'TEST_ORDINARY_MARKER_FIRST_TURN'
  const b = await turnBench()
  const [corr, next, remember] = WORDS(ORD)
  const t1 = b.start(corr)
  assert.ok(!b.stored().includes(ORD), 'not before the end')
  b.end(t1, ['WebSearch'], `ответ про ${ORD}`)
  b.end(b.start(next), [])
  b.end(b.start(remember), ['jarvis_vse_zakazy__vz_count'])
  const kbRows = JSON.stringify(b.kb.list({ limit: 200 }))
  assert.ok(kbRows.includes(ORD), 'the correction and the «запомни» are knowledge candidates')
  assert.ok(JSON.stringify(b.mem.tasks.list({ open: true, limit: 50 })).includes(ORD), 'the next step is a task')
  const s = b.stored()
  assert.ok(s.includes(`не Иванов, а ${ORD}`) && s.includes(`ответ про ${ORD}`), 'the question and the answer are episodes')
  assert.ok(s.includes(`запомни, что ${ORD}`), 'autolearn got the turns')
  b.close()
})

test("trialRun: what it writes goes back; the modules' own transactions nest inside it and still commit outside it", async () => {
  const { trialRun } = await import('../bridge/vzPrivacy.mjs')
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-vztrial-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  try {
    const inTrial = trialRun(kb, () => mem.episodes.add({ project: 'jarvis', kind: 'request', summary: `trial ${FT}`, detail: '' }))
    assert.ok(inTrial.id > 0, 'inside the trial the write happens and reads back')
    assert.ok(!JSON.stringify(mem.episodes.recent({ limit: 50 })).includes(FT), 'and is gone after it')
    mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'kept outside a trial', detail: '' })
    assert.ok(JSON.stringify(mem.episodes.recent({ limit: 50 })).includes('kept outside a trial'), 'outside a trial nothing changes')
    assert.throws(() => trialRun(kb, async () => 1), /synchronous/)
    assert.throws(() => trialRun(kb, () => trialRun(kb, () => 1)), /inside a transaction/)
    assert.ok(!JSON.stringify(mem.episodes.recent({ limit: 50 })).includes(FT))
  } finally {
    kb.close()
  }
  const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('utf8')).join('')
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!bytes.includes(FT), 'a rolled-back trial leaves nothing in the file')
})

test('server.mjs: the words are tried at the start and made at the end; the question waits for the end', () => {
  const src = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /const shadow = createPending\(\)\n\s+if \(savePending\.peek\(\)\) shadow\.offer\(savePending\.peek\(\)\)\n/)
  assert.match(src, /trialRun\(KNOWLEDGE\.kb, \(\) => words\(shadow, true\)\)/)
  assert.match(src, /step\(deps, pending, text, \{ log: \(line\) => console\.log\(tried \? `\$\{line\} \(tried, rolled back\)` : line\) \}\)/, 'a trial save is logged as rolled back')
  assert.match(src, /memTurn = \{ project, text, episodeId: null, request, words: \(fact = null\) => words\(savePending, false, fact\), /)
  assert.doesNotMatch(src, /remember\(request\)/, 'the question is not written at the start')
  assert.doesNotMatch(src, /looksVz|undoTurnStart/, 'no guess from the words')
  const start = src.slice(src.indexOf('const forgot = forget(deps, text'), src.indexOf('lastFactIds = r.used.knowledge'))
  assert.equal((start.match(/propose\(|step\(deps/g) ?? []).length, 2, 'propose and step appear once each, inside words()')
  assert.doesNotMatch(start.replace(/const words = \(pending, tried = false, fact = null\) => \{[\s\S]*?\n {8}\}\n/, ''), /propose\(|step\(deps|offerRemember\(/, 'and nowhere else at the start')
})

test('the trial leaves the real save waiting for «да» alone; the end of an ordinary turn resolves it for real', async () => {
  const b = await turnBench()
  const ORD = 'TEST_ORDINARY_MARKER_PENDING'
  b.end(b.start(`запомни, что ${ORD} — постоянный клиент`), [])
  const rec = () => b.kb.list({ limit: 200 }).find((r) => String(r.answer).includes(ORD))
  const kbBefore = JSON.stringify(b.kb.list({ limit: 200 }))
  assert.ok(rec() && !rec().verified, 'an ordinary «запомни» made an unconfirmed candidate')
  assert.ok(b.waiting(), 'and a save waits for «да»')
  const t = b.start('да')
  assert.equal(JSON.stringify(b.kb.list({ limit: 200 })), kbBefore, 'the trial of «да» left the knowledge as it was')
  assert.ok(b.waiting(), 'and the real save still waits')
  b.end(t, [])
  assert.equal(b.waiting(), false, 'at the end of the ordinary turn the «да» is taken for real')
  assert.notEqual(JSON.stringify(b.kb.list({ limit: 200 })), kbBefore, 'and the knowledge changed then')
  b.close()
})

test('trialRun under exceptions: a nested tx that fails, a trial that fails — nothing stays, the connection is clean, ordinary transactions as before', async () => {
  const { trialRun } = await import('../bridge/vzPrivacy.mjs')
  const { DB } = await import('../bridge/knowledge.mjs')
  const X = 'TEST_TRIAL_EXCEPTION_MARKER'
  const dir = mkdtempSync(join(process.cwd(), 'jarvis-vztx-'))
  const kb = openKnowledge({ dir })
  const mem = createMemory(kb)
  const db = kb[DB]
  const all = () => JSON.stringify([mem.episodes.recent({ limit: 200 }), mem.tasks.list({ open: true, limit: 50 }), kb.list({ limit: 200 })])
  try {
    // 1. Inside a trial: a write, a memory tx that throws (a task that does not exist) and is caught, more writes of
    //    knowledge, memory and tasks — each module's tx() nested as a savepoint; the trial then ends normally.
    const out = trialRun(kb, () => {
      mem.episodes.add({ project: 'jarvis', kind: 'request', summary: `${X} one`, detail: '' })
      assert.throws(() => mem.tasks.step(999999, { next: 'x' }), 'the nested tx fails…')
      assert.equal(db.isTransaction, true, '…and only its savepoint went back: the trial is still open')
      const t = mem.tasks.start({ project: 'jarvis', goal: `${X} goal`, next: `${X} next` })
      kb.add({ question: `${X} question`, answer: `${X} answer`, provenance: 'model' })
      assert.ok(all().includes(X), 'inside the trial the writes read back')
      return t.id
    })
    assert.ok(out > 0)
    assert.equal(db.isTransaction, false, 'the trial closed its transaction')
    assert.ok(!all().includes(X), 'after the trial: no episode, task or knowledge of it')
    // 2. The trial itself fails after writing: the error is the caller's, the writes are gone.
    assert.throws(() => trialRun(kb, () => {
      mem.episodes.add({ project: 'jarvis', kind: 'request', summary: `${X} two`, detail: '' })
      kb.add({ question: `${X} q2`, answer: `${X} a2`, provenance: 'model' })
      throw new Error('boom inside the trial')
    }), /boom inside the trial/)
    assert.equal(db.isTransaction, false)
    assert.ok(!all().includes(X), 'a failed trial leaves nothing either')
    // 3. Ordinary transactions, no trial: a write commits; a failing tx throws and leaves the connection clean.
    mem.episodes.add({ project: 'jarvis', kind: 'request', summary: 'TEST_ORDINARY_COMMIT_MARKER', detail: '' })
    kb.add({ question: 'TEST_ORDINARY_COMMIT_MARKER question', answer: 'TEST_ORDINARY_COMMIT_MARKER answer', provenance: 'model' })
    assert.throws(() => mem.tasks.step(999999, { next: 'x' }))
    assert.equal(db.isTransaction, false)
    assert.ok(all().includes('TEST_ORDINARY_COMMIT_MARKER'), 'ordinary writes are kept')
  } finally {
    kb.close()
  }
  const bytes = readdirSync(dir).map((f) => readFileSync(join(dir, f)).toString('utf8')).join('')
  rmSync(dir, { recursive: true, force: true })
  assert.ok(!bytes.includes(X), 'nothing of the trials in the database file')
  assert.ok(bytes.includes('TEST_ORDINARY_COMMIT_MARKER'), 'the ordinary writes are in the file')
})
