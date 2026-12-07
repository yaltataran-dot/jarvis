import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB, KnowledgeError, SCHEMA_VERSION, migrateKnowledge, openKnowledge, restoreKnowledge } from '../bridge/knowledge.mjs'
import { CANDIDATE_TTL_MS, CONFIRM_MS, CONTRACT, INTENTS, LIMITS, PENDING_MAX, RESERVED_WORDS, SUPPORTED, checkIntent, createVoiceAliases, keyOf } from '../bridge/voiceAlias.mjs'
import { VOICE_ALIAS_PATHS, handleVoiceAlias } from '../bridge/voiceAliasRoute.mjs'
import { createMemory, runMemory } from '../bridge/memoryAdmin.mjs'

const contract = JSON.parse(readFileSync(new URL('./voice-alias.contract.json', import.meta.url), 'utf8'))

const YUG = { project: 'yug-transfer' }
const PHRASE = 'открой проект ю в трансфер'
const mine = (over = {}) => ({ heard: PHRASE, corrected: 'открой проект Юг-Трансфер', intent: 'open-project', params: YUG, ...over })

let dir, kb, va, clock
const tick = () => new Date(clock)
const advance = (ms) => void (clock += ms)
const open = (opts = {}) => {
  kb = openKnowledge({ dir, now: tick })
  va = createVoiceAliases(kb, { now: tick, ...opts })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jarvis-va-'))
  clock = Date.parse('2026-10-22T09:00:00Z')
  open()
})
afterEach(() => {
  try {
    kb.close()
  } catch {
    /* a test closed it already */
  }
  rmSync(dir, { recursive: true, force: true })
})

const rows = () => kb[DB].prepare('SELECT * FROM voice_aliases ORDER BY id').all().map((r) => ({ ...r }))

// ---------------------------------------------------------------- the contract file both sides read

test('the contract file and the bridge say the same thing: version, intents, stop words, limits, paths', () => {
  assert.equal(contract.contract, CONTRACT)
  assert.deepEqual(SUPPORTED, [1])
  assert.deepEqual(JSON.parse(JSON.stringify(INTENTS)), contract.intents)
  assert.deepEqual([...RESERVED_WORDS].sort(), [...contract.reserved].sort())
  assert.equal(LIMITS.phrase, contract.limits.phrase)
  assert.equal(LIMITS.minPhrase, contract.limits.minPhrase)
  assert.equal(LIMITS.minWords, contract.limits.minWords)
  assert.equal(PENDING_MAX, contract.limits.pendingMax)
  assert.deepEqual(VOICE_ALIAS_PATHS, contract.paths)
})

test('every refusal the contract lists is refused here, for the reason it names, and nothing is written', () => {
  for (const v of contract.refused) {
    const out = handleVoiceAlias(va, v.route, v.request, { log: () => {} })
    assert.equal(out.status, 200, v.name)
    assert.equal(out.body.ok, false, v.name)
    assert.equal(out.body.reason, v.reason, v.name)
    assert.equal(out.body.v, CONTRACT, v.name)
  }
  assert.equal(rows().length, 0)
})

test('the contract file\'s own requests are good ones: propose, confirm with its token, lookup', () => {
  const log = () => {}
  const p = handleVoiceAlias(va, 'propose', contract.requests.propose, { log }).body
  assert.equal(p.ok, true)
  assert.equal(p.status, 'candidate')
  const c = handleVoiceAlias(va, 'confirm', { v: 1, id: p.id, token: p.token }, { log }).body
  assert.deepEqual({ ok: c.ok, status: c.status }, { ok: true, status: 'confirmed' })
  const l = handleVoiceAlias(va, 'lookup', contract.requests.lookup, { log }).body
  assert.deepEqual(l, { v: 1, ok: true, hit: true, id: p.id, intent: 'open-project', params: YUG })
  // The shape of the example confirm request is the page's: an integer id and a text token.
  assert.equal(typeof contract.requests.confirm.id, 'number')
  assert.equal(typeof contract.requests.confirm.token, 'string')
})

// ---------------------------------------------------------------- 1. candidate → confirmed

test('a proposal is a candidate that nothing finds; only the confirmation with its token makes it live', () => {
  const p = va.propose(mine())
  assert.equal(p.ok, true)
  assert.equal(p.status, 'candidate')
  assert.match(p.token, /^[0-9a-f]{32}$/)
  assert.deepEqual(va.lookup(PHRASE), { hit: false, reason: 'unknown' })
  assert.equal(va.get(p.id).provenance, 'extracted')
  const c = va.confirm(p.id, p.token)
  assert.deepEqual(c, { ok: true, id: p.id, status: 'confirmed' })
  const a = va.get(p.id)
  assert.equal(a.provenance, 'user-confirmed')
  assert.equal(a.confirmedVia, 'voice')
  assert.ok(a.confirmedAt)
  assert.deepEqual(va.lookup(PHRASE), { hit: true, id: p.id, intent: 'open-project', params: YUG })
  // The token is spent: it is not kept on a confirmed record.
  assert.equal(rows()[0].token, null)
})

test('a «да» for another question, a made-up one or a late one confirms nothing', () => {
  const p = va.propose(mine())
  const other = va.propose(mine({ heard: 'открой проект югтрансфер сайт' }))
  assert.throws(() => va.confirm(p.id, other.token), (e) => e.code === 'bad-token')
  assert.throws(() => va.confirm(p.id, ''), (e) => e.code === 'bad-token')
  assert.throws(() => va.confirm(p.id, undefined), (e) => e.code === 'bad-token')
  assert.throws(() => va.confirm(p.id, 'f'.repeat(32)), (e) => e.code === 'bad-token')
  assert.throws(() => va.confirm(999, p.token), (e) => e.code === 'not-found')
  assert.throws(() => va.confirm('1', p.token), (e) => e.code === 'not-found')
  advance(CONFIRM_MS + 1)
  assert.throws(() => va.confirm(p.id, p.token), (e) => e.code === 'expired')
  assert.deepEqual(va.lookup(PHRASE), { hit: false, reason: 'unknown' })
  assert.equal(va.stats().confirmed, 0)
})

test('a proposal made again is the same candidate with a fresh token; the old one stops working', () => {
  const a = va.propose(mine())
  advance(1000)
  const b = va.propose(mine())
  assert.equal(b.id, a.id)
  assert.notEqual(b.token, a.token)
  assert.equal(rows().length, 1)
  assert.throws(() => va.confirm(a.id, a.token), (e) => e.code === 'bad-token')
  assert.equal(va.confirm(b.id, b.token).status, 'confirmed')
})

test('confirming twice is the same answer; teaching a taught phrase the same thing is a duplicate, not a new record', () => {
  const p = va.propose(mine())
  va.confirm(p.id, p.token)
  assert.deepEqual(va.confirm(p.id, p.token), { ok: true, already: true, id: p.id, status: 'confirmed' })
  assert.deepEqual(va.propose(mine()), { ok: true, duplicate: true, id: p.id, status: 'confirmed' })
  assert.equal(rows().length, 1)
})

test('a phrase is found whole and by its words, not by a part of it, a pattern or the SQL wildcards', () => {
  const p = va.propose(mine())
  va.confirm(p.id, p.token)
  for (const said of [PHRASE, 'Открой проект «ю в трансфер»!', '  ОТКРОЙ  ПРОЕКТ  Ю В ТРАНСФЕР ', 'открой проект ю в трансфер.']) {
    assert.equal(va.lookup(said).hit, true, said)
  }
  for (const said of ['открой проект ю в трансфе', 'проект ю в трансфер', 'открой проект ю в трансфер сегодня', '%', 'открой%', 'открой проект ю в тран_фер', "' OR '1'='1", 'открой проект .* трансфер']) {
    assert.equal(va.lookup(said).hit, false, said)
  }
})

// ---------------------------------------------------------------- 2. rejected, edited, removed

test('a rejected alias is out of every lookup, stays on record, and cannot be confirmed or edited', () => {
  const p = va.propose(mine())
  va.confirm(p.id, p.token)
  const r = va.reject(p.id)
  assert.equal(r.status, 'rejected')
  assert.deepEqual(va.lookup(PHRASE), { hit: false, reason: 'unknown' })
  assert.equal(va.list({ status: 'rejected' }).length, 1)
  assert.throws(() => va.confirm(p.id, 'x', { via: 'terminal' }), (e) => e.code === 'not-a-candidate')
  assert.throws(() => va.edit(p.id, { params: YUG }), (e) => e.code === 'not-editable')
  // The same phrase can be taught again: a new candidate beside the rejected one.
  const again = va.propose(mine())
  assert.notEqual(again.id, p.id)
  assert.equal(rows().length, 2)
})

test('editing re-checks the meaning as a new one is checked, keeps the status and drops an open token', () => {
  const p = va.propose(mine())
  const e = va.edit(p.id, { intent: 'open-project', params: YUG, corrected: 'открой проект Юг-Трансфер, пожалуйста' })
  assert.equal(e.status, 'candidate')
  assert.equal(e.rev, 2)
  assert.equal(e.corrected, 'открой проект Юг-Трансфер, пожалуйста')
  assert.throws(() => va.confirm(p.id, p.token), (err) => err.code === 'bad-token')
  assert.throws(() => va.edit(p.id, { intent: 'turn-on-lights' }), (err) => err.code === 'bad-intent')
  assert.throws(() => va.edit(p.id, { params: { project: 'evil' } }), (err) => err.code === 'bad-params')
  assert.throws(() => va.edit(p.id, { params: { project: 'yug-transfer', x: 1 } }), (err) => err.code === 'bad-params')
  assert.equal(va.get(p.id).rev, 2, 'a refused edit changes nothing')
  assert.equal(va.edit(p.id, { corrected: '' }).corrected, '')
})

test('removing deletes the record for good; a record that is not there is said so', () => {
  const p = va.propose(mine())
  va.confirm(p.id, p.token)
  assert.equal(va.remove(p.id), true)
  assert.deepEqual(va.lookup(PHRASE), { hit: false, reason: 'unknown' })
  assert.equal(rows().length, 0)
  assert.throws(() => va.remove(p.id), (e) => e.code === 'not-found')
  assert.throws(() => va.get(7), (e) => e.code === 'not-found')
})

// ---------------------------------------------------------------- 3. conflicts

test('a second meaning for a taught phrase is a conflict: a candidate pointing at it, which a spoken «да» cannot confirm', () => {
  const first = va.propose(mine())
  va.confirm(first.id, first.token)
  // Only one project exists today; the conflict is made with the same meaning proposed under a fabricated live row.
  kb[DB].prepare("UPDATE voice_aliases SET params = ? WHERE id = ?").run('{"project":"other"}', first.id)
  const second = va.propose(mine())
  assert.equal(second.conflict, true)
  assert.equal(va.get(second.id).relatedId, first.id)
  assert.throws(() => va.confirm(second.id, second.token), (e) => e.code === 'conflict')
  assert.equal(va.lookup(PHRASE).id, first.id, 'the old meaning still answers')
  // By hand, a person settles it: the old one is rejected, the new one lives.
  va.confirm(second.id, null, { via: 'terminal' })
  assert.equal(va.get(first.id).status, 'rejected')
  assert.equal(va.lookup(PHRASE).id, second.id)
  assert.equal(va.get(second.id).confirmedVia, 'terminal')
})

test('two live meanings for one phrase cannot exist, whatever is tried', () => {
  const a = va.propose(mine())
  const b = va.propose(mine({ heard: 'открой проект ю в трансфер сайт' }))
  va.confirm(a.id, a.token)
  assert.throws(() => kb[DB].prepare("UPDATE voice_aliases SET pkey = ?, status = 'confirmed' WHERE id = ?").run(va.get(a.id).heard && 'открой проект ю в трансфер', b.id), /UNIQUE/)
})

// ---------------------------------------------------------------- 4. limits and what is refused

test('limits: length, words, waiting candidates, and the day a candidate may wait', () => {
  assert.throws(() => va.propose(mine({ heard: 'открой '.repeat(40) })), (e) => e.code === 'too-long')
  assert.throws(() => va.propose(mine({ heard: 'х'.repeat(LIMITS.phrase + 1) })), (e) => e.code === 'too-long')
  assert.throws(() => va.propose(mine({ corrected: 'а '.repeat(150) })), (e) => e.code === 'too-long')
  assert.doesNotThrow(() => va.propose(mine({ heard: `${'а'.repeat(98)} ${'б'.repeat(99)}` })))
  kb.close()
  rmSync(join(dir, 'knowledge.db'))
  open({ pendingMax: 3 })
  for (let i = 0; i < 3; i++) va.propose(mine({ heard: `открой проект номер ${'один два три'.split(' ')[i]}` }))
  assert.throws(() => va.propose(mine({ heard: 'открой проект номер четыре' })), (e) => e.code === 'too-many-pending')
  // The same one again is not a fourth.
  assert.doesNotThrow(() => va.propose(mine({ heard: 'открой проект номер один' })))
  advance(CANDIDATE_TTL_MS + 1000)
  assert.doesNotThrow(() => va.propose(mine({ heard: 'открой проект номер четыре' })))
  assert.equal(va.stats().candidate, 1, 'the day-old ones are gone')
})

test('refused before anything is written: a credential, a stop word, a phrase too short, a phrase that is not text', () => {
  const attempts = [
    [mine({ heard: 'мой ключ sk-ant-api03-' + 'A'.repeat(40) }), 'secret'],
    [mine({ corrected: 'ключ sk-ant-api03-' + 'A'.repeat(40) }), 'secret'],
    [mine({ heard: 'стоп стоп' }), 'reserved'],
    [mine({ heard: 'хватит отмена' }), 'reserved'],
    [mine({ heard: 'трансфер' }), 'too-short'],
    [mine({ heard: 'да' }), 'too-short'],
    [mine({ heard: '   ' }), 'empty'],
    [mine({ heard: 42 }), 'bad-phrase'],
    [mine({ heard: null }), 'bad-phrase'],
    [mine({ heard: PHRASE, corrected: PHRASE.toUpperCase() + '!' }), 'same-phrase'],
  ]
  for (const [args, code] of attempts) assert.throws(() => va.propose(args), (e) => e instanceof KnowledgeError && e.code === code, `${JSON.stringify(args.heard)} → ${code}`)
  for (const word of RESERVED_WORDS) assert.throws(() => keyOf(`${word} ${word}`), (e) => ['reserved', 'too-short'].includes(e.code), word)
  assert.equal(rows().length, 0)
})

test('an intent nobody knows and parameters outside its schema are refused, whatever shape they come in', () => {
  const bad = [
    ['turn-on-lights', YUG, 'bad-intent'],
    ['', YUG, 'bad-intent'],
    [null, YUG, 'bad-intent'],
    [['open-project'], YUG, 'bad-intent'],
    ['__proto__', YUG, 'bad-intent'],
    ['constructor', YUG, 'bad-intent'],
    ['open-project', null, 'bad-params'],
    ['open-project', [], 'bad-params'],
    ['open-project', 'yug-transfer', 'bad-params'],
    ['open-project', {}, 'bad-params'],
    ['open-project', { project: 'evil' }, 'bad-params'],
    ['open-project', { project: ['yug-transfer'] }, 'bad-params'],
    ['open-project', { project: 'yug-transfer', url: 'https://evil.example/' }, 'bad-params'],
    ['open-project', JSON.parse('{"project":"yug-transfer","__proto__":{"x":1}}'), 'bad-params'],
  ]
  for (const [intent, params, code] of bad) {
    assert.throws(() => va.propose(mine({ intent, params })), (e) => e.code === code, `${String(intent)} ${JSON.stringify(params)}`)
  }
  const params = { project: 'yug-transfer' }
  const checked = checkIntent('open-project', params)
  assert.deepEqual(checked, params)
  assert.notEqual(checked, params, 'a fresh object: the caller\'s is never what is stored')
  assert.equal(rows().length, 0)
})

// ---------------------------------------------------------------- 5. text is data, SQL is parameterised

test('a phrase full of quotes, SQL and markup is stored as the data it is, and the table is untouched', () => {
  const nasty = [
    "открой проект'; DROP TABLE voice_aliases; --",
    'открой проект " OR 1=1 --',
    'открой проект <script>alert(1)</script> {{7*7}} ${process.exit(1)}',
    'открой проект `rm -rf /` $(reboot)',
    'открой проект \u0000\u0007 с управляющими',
  ]
  for (const heard of nasty) {
    const p = va.propose(mine({ heard }))
    va.confirm(p.id, p.token)
    const back = va.lookup(heard)
    assert.equal(back.hit, true, heard)
    assert.equal(back.intent, 'open-project')
  }
  assert.equal(rows().length, nasty.length)
  assert.equal(va.stats().confirmed, nasty.length)
  assert.equal(va.lookup('«что-то совсем другое»').hit, false)
  assert.ok(rows().every((r) => !r.heard.includes('\u0000') && !r.heard.includes('\u0007')), 'control characters are not stored')
})

test('no statement in voiceAlias.mjs is built from a phrase: every value is a bound parameter', () => {
  const code = readFileSync(new URL('../bridge/voiceAlias.mjs', import.meta.url), 'utf8')
  const sql = [...code.matchAll(/`([^`]*(?:SELECT|UPDATE|INSERT|DELETE)[^`]*)`/g)].map((m) => m[1])
  for (const s of sql) {
    const interpolated = [...s.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1].trim())
    for (const i of interpolated) assert.equal(i, "status ? 'WHERE status = ?' : ''", `only a fixed fragment may be spliced into a statement: ${i}`)
  }
  for (const s of code.match(/\.(?:prepare|exec)\(([^)]*)\)/g) ?? []) assert.doesNotMatch(s, /\+\s*(?:said|heard|text|key|phrase|corrected|token|intent|params)/, s)
  assert.doesNotMatch(code, /\beval\(|new Function|child_process|\bexec\(\s*[`'"][^`'"]*\$\{/)
})

// ---------------------------------------------------------------- 6. the HTTP side

test('the routes answer 200 with ok:false for a refusal, and the same answer for a feature that is off', () => {
  const log = () => {}
  assert.deepEqual(handleVoiceAlias(null, 'lookup', { v: 1, text: PHRASE }, { log }), { status: 200, body: { v: 1, ok: false, reason: 'disabled' } })
  assert.equal(handleVoiceAlias(va, 'nope', { v: 1 }, { log }).body.reason, 'bad-request')
  for (const body of [null, 5, 'x', [], undefined]) assert.equal(handleVoiceAlias(va, 'lookup', body, { log }).body.reason, 'bad-request', JSON.stringify(body))
  const unsupported = handleVoiceAlias(va, 'lookup', { v: 9, text: PHRASE }, { log }).body
  assert.deepEqual(unsupported, { v: 1, ok: false, reason: 'unsupported-version', supported: [1] })
})

test('a lookup counts a use after the answer (deferred), never before it', () => {
  const p = va.propose(mine())
  va.confirm(p.id, p.token)
  const later = []
  const out = handleVoiceAlias(va, 'lookup', { v: 1, text: PHRASE }, { log: () => {}, defer: (fn) => later.push(fn) })
  assert.equal(out.body.hit, true)
  assert.equal(va.get(p.id).uses, 0)
  later.forEach((fn) => fn())
  assert.equal(va.get(p.id).uses, 1)
  assert.ok(va.get(p.id).lastUsedAt)
})

test('the log carries ids and reasons, never a phrase', () => {
  const lines = []
  const log = (l) => lines.push(l)
  const p = handleVoiceAlias(va, 'propose', { v: 1, ...mine({ heard: 'открой проект секретное слово ю' }) }, { log }).body
  handleVoiceAlias(va, 'confirm', { v: 1, id: p.id, token: p.token }, { log })
  handleVoiceAlias(va, 'lookup', { v: 1, text: 'открой проект секретное слово ю' }, { log, defer: (f) => f() })
  handleVoiceAlias(va, 'lookup', { v: 1, text: 'совсем другое выражение целиком' }, { log })
  assert.ok(lines.length >= 4)
  assert.ok(lines.every((l) => l.startsWith('[voice-alias]') && !/секретное|открой|выражение/.test(l)), lines.join(' | '))
  assert.ok(lines.every((l) => !p.token || !l.includes(p.token)), 'and never a token')
})

test('storage that is gone or broken is an answer, not a crash: a closed file, a dropped table, a refused write', () => {
  const log = () => {}
  const p = va.propose(mine())
  kb.close()
  for (const [route, body] of [['lookup', { v: 1, text: PHRASE }], ['propose', { v: 1, ...mine() }], ['confirm', { v: 1, id: p.id, token: p.token }]]) {
    let out
    assert.doesNotThrow(() => (out = handleVoiceAlias(va, route, body, { log })), route)
    assert.deepEqual(out.body, { v: 1, ok: false, reason: 'error' }, route)
  }
  // A lookup must not even need to throw to the page: it is a miss.
  assert.deepEqual(handleVoiceAlias(va, 'lookup', { v: 1, text: PHRASE }, { log }).body.ok, false)
})

test('a file that cannot hold aliases says so, and the bridge runs without them', () => {
  assert.throws(() => createVoiceAliases(null), (e) => e.code === 'no-db')
  assert.throws(() => createVoiceAliases({}), (e) => e.code === 'no-db')
  kb[DB].exec('DROP TABLE voice_aliases')
  assert.throws(() => createVoiceAliases(kb), (e) => e.code === 'needs-migration' && /voice_aliases/.test(e.message))
  const old = mkdtempSync(join(tmpdir(), 'jarvis-va-v1-'))
  try {
    makeV1(old)
    const v1 = openKnowledge({ dir: old })
    assert.equal(v1.needsMigration, true)
    assert.throws(() => createVoiceAliases(v1), (e) => e.code === 'needs-migration' && /schema 1/.test(e.message))
    v1.close()
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
})

test('wiring: the bridge builds the aliases only when JARVIS_VOICE_ALIAS=1, and only knows the three paths', () => {
  const server = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8')
  assert.match(server, /process\.env\.JARVIS_VOICE_ALIAS !== '1' \|\| !KNOWLEDGE\.kb\) return null/)
  assert.match(server, /Object\.values\(VOICE_ALIAS_PATHS\)\.includes\(req\.url\)/)
  assert.match(server, /body\.length > 4096/)
  // The same gates as every other route: the host and the origin are checked before any route.
  assert.ok(server.indexOf('hostAllowed(req.headers.host)') < server.indexOf('VOICE_ALIAS_PATHS)'))
  assert.ok(server.indexOf('originAllowed(origin)') < server.indexOf('VOICE_ALIAS_PATHS)'))
})

// ---------------------------------------------------------------- 7. by hand

const cli = async (argv, { tty = false, answers = [] } = {}) => {
  const out = []
  const io = { tty, ask: async () => answers.shift() ?? '', out: (s) => out.push(String(s)), err: (s) => out.push(`ERR ${s}`) }
  const code = await runMemory(argv, { mem: createMemory(kb, { now: tick }), kb, io })
  return { code, out: out.join('\n') }
}

test('by hand: listing and showing work anywhere; confirming, rejecting, editing and deleting only at a terminal, and ask first', async () => {
  const p = va.propose(mine())
  assert.match((await cli(['aliases'])).out, /\[candidate\].*ю в трансфер.*open-project/)
  assert.match((await cli(['aliases', '--status', 'confirmed'])).out, /Соответствий нет/)
  assert.match((await cli(['alias', String(p.id)])).out, /исправлено: «открой проект Юг-Трансфер»/)
  for (const cmd of ['alias-confirm', 'alias-reject', 'alias-delete', 'alias-edit']) {
    const r = await cli([cmd, String(p.id), '--intent', 'open-project'], { tty: false })
    assert.equal(r.code, 3, cmd)
  }
  assert.equal(va.get(p.id).status, 'candidate')
  // A person who answers anything but «да» changes nothing.
  assert.equal((await cli(['alias-confirm', String(p.id)], { tty: true, answers: ['нет'] })).code, 1)
  assert.equal(va.get(p.id).status, 'candidate')
  assert.equal((await cli(['alias-confirm', String(p.id)], { tty: true, answers: ['да'] })).code, 0)
  assert.equal(va.get(p.id).confirmedVia, 'terminal')
  assert.equal(va.lookup(PHRASE).hit, true)
  const edited = await cli(['alias-edit', String(p.id), '--params', '{"project":"yug-transfer"}'], { tty: true })
  assert.equal(edited.code, 0)
  assert.equal((await cli(['alias-edit', String(p.id), '--params', '{"project":"evil"}'], { tty: true })).code, 1)
  assert.equal((await cli(['alias-edit', String(p.id), '--params', 'not json'], { tty: true })).code, 2)
  assert.equal((await cli(['alias-edit', String(p.id)], { tty: true })).code, 2)
  assert.equal((await cli(['alias-reject', String(p.id)], { tty: true, answers: ['да'] })).code, 0)
  assert.equal(va.lookup(PHRASE).hit, false)
  assert.equal((await cli(['alias-delete', String(p.id)], { tty: true, answers: ['да'] })).code, 0)
  assert.equal(rows().length, 0)
  assert.equal((await cli(['aliases', '--status', 'bogus'])).code, 1)
})

// ---------------------------------------------------------------- 8. migration, on copies only

const V1 = `
CREATE TABLE knowledge (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('fact','preference','qa','self','note')),
  topic TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', qkey TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL,
  provenance TEXT NOT NULL, confidence TEXT NOT NULL CHECK (confidence IN ('verified','unverified')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded')), volatile INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, confirmed_at TEXT, expires_at TEXT,
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX knowledge_qkey ON knowledge (qkey) WHERE qkey <> '';
CREATE VIRTUAL TABLE knowledge_fts USING fts5(question, answer, topic, content='knowledge', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge BEGIN
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
END;
CREATE TRIGGER knowledge_au AFTER UPDATE OF question, answer, topic ON knowledge BEGIN
  INSERT INTO knowledge_fts (knowledge_fts, rowid, question, answer, topic) VALUES ('delete', old.id, old.question, old.answer, old.topic);
  INSERT INTO knowledge_fts (rowid, question, answer, topic) VALUES (new.id, new.question, new.answer, new.topic);
END;
PRAGMA user_version = 1;
`

/** A schema-1 file with three records, as it shipped. */
function makeV1(folder) {
  const d = new DatabaseSync(join(folder, 'knowledge.db'))
  d.exec('PRAGMA journal_mode = WAL')
  d.exec(V1)
  const ins = d.prepare(
    "INSERT INTO knowledge (kind, topic, question, qkey, answer, provenance, confidence, status, source, created_at, updated_at, confirmed_at, hits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'cli', '2026-10-17T05:45:30Z', '2026-10-17T05:45:30Z', ?, ?)",
  )
  ins.run('fact', 'JARVIS', 'Как зовут помощника', 'как зовут помощника', 'Юг-Трансфер', 'user-explicit', 'verified', 'active', '2026-10-17T05:45:30Z', 3)
  ins.run('qa', '', 'Где стоит сервер', 'где стоит сервер', 'В Москве', 'model', 'unverified', 'superseded', null, 0)
  ins.run('note', 'кофе', '', '', 'Капучино без сахара', 'extracted', 'unverified', 'active', null, 0)
  d.close()
}

test('migrating a COPY of a schema-1 file: the aliases table is there, every record is kept, integrity is ok, twice is a no-op', () => {
  const work = mkdtempSync(join(tmpdir(), 'jarvis-va-mig-'))
  try {
    makeV1(work)
    const before = new DatabaseSync(join(work, 'knowledge.db'), { readOnly: true })
    const keep = before.prepare('SELECT id, kind, question, answer, provenance, confidence, status, hits FROM knowledge ORDER BY id').all().map((r) => ({ ...r }))
    before.close()
    assert.equal(keep.length, 3)

    const r = migrateKnowledge({ dir: work, now: tick })
    assert.deepEqual({ status: r.status, from: r.from, to: r.to, records: r.records }, { status: 'migrated', from: 1, to: SCHEMA_VERSION, records: 3 })
    assert.ok(r.backup && existsSync(r.backup), 'a checked backup is written first')

    const d = new DatabaseSync(join(work, 'knowledge.db'), { readOnly: true })
    try {
      assert.equal(d.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION)
      assert.equal(d.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'voice_aliases'").get(), 'the aliases table')
      assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'voice_aliases_live'").get(), 'its one-live-meaning index')
      assert.deepEqual(d.prepare('SELECT id, kind, question, answer, provenance, confidence, status, hits FROM knowledge ORDER BY id').all().map((x) => ({ ...x })), keep)
      assert.equal(d.prepare('SELECT COUNT(*) AS n FROM voice_aliases').get().n, 0)
    } finally {
      d.close()
    }
    assert.equal(migrateKnowledge({ dir: work, now: tick }).status, 'already')

    // …and the aliases work on the migrated copy.
    const kb2 = openKnowledge({ dir: work, now: tick })
    try {
      const v = createVoiceAliases(kb2, { now: tick })
      const p = v.propose(mine())
      v.confirm(p.id, p.token)
      assert.equal(v.lookup(PHRASE).hit, true)
      assert.equal(kb2.stats().total, 3, 'the knowledge answers as before')
    } finally {
      kb2.close()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

test('restoring the backup returns the schema-1 file exactly: its version, its records, no aliases table; the migrated file is kept aside', () => {
  const work = mkdtempSync(join(tmpdir(), 'jarvis-va-rest-'))
  try {
    makeV1(work)
    const original = join(work, 'original.copy')
    copyFileSync(join(work, 'knowledge.db'), original)
    const m = migrateKnowledge({ dir: work, now: tick })
    const back = restoreKnowledge({ dir: work, backup: m.backup, now: tick })
    assert.equal(back.version, 1)
    assert.equal(back.records, 3)
    assert.ok(back.replaced && existsSync(back.replaced), 'the migrated file is renamed, not deleted')
    const d = new DatabaseSync(join(work, 'knowledge.db'), { readOnly: true })
    try {
      assert.equal(d.prepare('PRAGMA user_version').get().user_version, 1)
      assert.equal(d.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.equal(d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'voice_aliases'").get().n, 0)
      assert.equal(d.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n, 3)
    } finally {
      d.close()
    }
    const o = new DatabaseSync(original, { readOnly: true })
    const r = new DatabaseSync(join(work, 'knowledge.db'), { readOnly: true })
    try {
      const rowsOf = (db) => db.prepare('SELECT * FROM knowledge ORDER BY id').all().map((x) => ({ ...x }))
      assert.deepEqual(rowsOf(r), rowsOf(o))
    } finally {
      o.close()
      r.close()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
