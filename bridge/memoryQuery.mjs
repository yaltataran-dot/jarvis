/**
 * Questions put to the memory itself: «что ты обо мне помнишь», «на чём мы
 * остановились», «какая следующая задача», «какие решения мы приняли»,
 * «покажи незавершённые задачи», «что изменилось с прошлого раза», «что у
 * тебя с памятью».
 *
 * The answer is built from what is stored and from nothing else: no model is
 * asked, so nothing is guessed. What is not stored is said to be unknown, and a
 * guess between two equally recent projects is not made — the user is asked
 * which one. Unconfirmed records (a candidate, a model's answer) are never read
 * out as facts; an old decision that was replaced or retired is not read out at
 * all. Each project is read on its own: JARVIS's records are never mixed into an
 * answer about Yug-Transfer, and the other way round.
 *
 * Read-only. It writes nothing, never throws at the caller (a broken base is
 * a miss, and the question goes on as any other), and costs a few indexed
 * reads — it runs on the voice path, inside the page's 350 ms deadline.
 */
import { profileRecords, recentPairs } from './carryOver.mjs'
import { DEFAULT_PROJECT, questionKey } from './knowledge.mjs'
import { objectIds, overlap, sameObject, stems } from './memoryText.mjs'

/** Two projects whose last work lies closer than this are equally likely: the user is asked. */
export const AMBIGUOUS_MS = 6 * 3600_000
/** Where what the user dictates is filed (confirmedFacts.mjs). */
export const PRICE_TOPIC = 'цены'
export const FACT_TOPIC = 'факты'
/** Work separated by a gap longer than this is another session. */
export const SESSION_GAP_MS = 4 * 3600_000
/** A spoken answer is cut at a whole item below this length. */
export const SPOKEN_MAX = 900

const PROJECT_NAME = { jarvis: 'JARVIS', 'yug-transfer': 'Юг-Трансфер', shared: 'общие сведения' }
const STATUS_WORD = {
  active: 'выполняется', paused: 'отложена', interrupted: 'прервана', failed: 'заблокирована ошибкой', done: 'завершена', cleared: 'отменена',
}

const YUG = /юг[\s-]*трансфер|ю\s*в\s*трансфер|южн\S*\s+трансфер|yug[\s-]*transfer/i
// «Джарвис» is also how he is addressed, so it names the project only after «по / о / про / проект».
const JARVIS_PROJECT = /(?:^|\s)(?:по|о|об|про|для|в)\s+(?:проект\S*\s+)?(?:jarvis|джарвис\S*)(?:\s|$)|(?:^|\s)проект\S*\s+(?:jarvis|джарвис\S*)(?:\s|$)/i

/** Which project a phrase names, or null when it names none. */
export function namedProject(text) {
  const t = String(text ?? '')
  if (YUG.test(t)) return 'yug-transfer'
  if (JARVIS_PROJECT.test(questionKey(t).replace(/^(?:джарвис|jarvis)\s+/, ''))) return 'jarvis'
  return null
}

const ADDRESS = /^(?:(?:джарвис|jarvis)\s+)?(?:(?:скажи|пожалуйста|а|ну|слушай)\s+)*/

const RECENT = /(?:^|\s)(?:в\s+прошлый\s+раз|прошлый\s+раз|ранее|раньше|вчера|недавно)(?=\s|$)/g
const PROJECT_MENTION = /(?:^|\s)(?:в|по|для|про)\s+(?:проект\S*\s+)?(?:jarvis|джарвис\S*|юг[\s-]*трансфер\S*|yug[\s-]*transfer)(?=\s|$)/g
const PROJECT_WORD = /(?:^|\s)(?:в|по|для)\s+проект\S*(?=\s|$)/g

/** What is left of «… по голосовой модели в проекте JARVIS в прошлый раз» once the project and the time are taken out: the subject. */
function decisionTopic(rest) {
  let r = ` ${rest ?? ''} `
  const recent = RECENT.test(r)
  r = r.replace(RECENT, ' ').replace(PROJECT_MENTION, ' ').replace(PROJECT_WORD, ' ')
  const topic = r.replace(/^\s*(?:по|насчет|про|о|об)\s+/, '').replace(/\s+/g, ' ').trim()
  return { topic, recent }
}

/**
 * What the phrase asks of the memory, or null when it is not about the memory.
 * @returns {null | { type: 'me' | 'project' | 'stopped' | 'next' | 'decisions' | 'open' | 'changed' | 'self', project: string | null, topic?: string }}
 */
export function parseQuery(text) {
  const key = questionKey(text).replace(ADDRESS, '')
  if (!key || key.length > 160) return null
  const project = namedProject(text)

  if (/^(?:что (?:ты )?(?:помнишь|знаешь) (?:обо мне|про меня)|что ты обо мне (?:помнишь|знаешь)|что тебе (?:обо мне )?известно(?: обо мне)?)$/.test(key)) {
    return { type: 'me', project: null }
  }
  if (/^что (?:ты )?помнишь (?:о|об|про)\s+(?:(?:нашем|этом|том)\s+)?проект\S*/.test(key) || /^что (?:ты )?помнишь (?:о|об|про)\s+(?:jarvis|джарвис\S*)$/.test(key) || (project && /^что (?:ты )?помнишь/.test(key))) {
    return { type: 'project', project: project ?? (/(?:jarvis|джарвис)/.test(key.replace(/^что (?:ты )?помнишь (?:о|об|про)\s+/, '')) ? 'jarvis' : null) }
  }
  if (/^(?:на ч[её]м (?:мы )?остановил\S*|(?:давай(?:те)? )?продолж(?:им|аем)(?: работу)?|(?:давай(?:те)? )?продолж(?:им|аем) работу)(?:\s|$)/.test(key)) {
    return { type: 'stopped', project }
  }
  if (/^(?:какая )?следующая задача|^(?:какой )?следующий (?:шаг|этап)|^что (?:у нас )?дальше(?: по плану)?(?:\s|$)/.test(key)) {
    return { type: 'next', project }
  }
  // «какие решения мы приняли по …», «что мы решили по …», «что решили по проекту JARVIS», «что мы решили в прошлый раз»
  const dec =
    /^какие (?:решения|ограничения) (?:мы |вы )?(?:приняли|принимали|принято|установили)(?:\s+(.+))?$/.exec(key) ??
    /^какое решение (?:мы |вы )?(?:приняли|принято|принимали)(?:\s+(.+))?$/.exec(key) ??
    /^что (?:мы |вы |ты )?(?:решили|решаем|постановили|порешили)(?:\s+(.+))?$/.exec(key)
  if (dec) return { type: 'decisions', project, ...decisionTopic(dec[1]) }
  if (/^(?:покажи|какие|перечисли|скажи|назови)\s+(?:мои\s+)?(?:текущие|незавершенные|открытые|активные|невыполненные)\s+(?:задачи|дела)$/.test(key)) {
    return { type: 'open', project }
  }
  if (/^что (?:изменилось|нового)(?: с прошлого раза| с прошлой сессии| после прошлого раза)?$/.test(key)) return { type: 'changed', project }
  // «Какие тарифы я просил запомнить», «что я просил запомнить»: read out as stored, with no model to reword a figure.
  const asked = /^(?:что|какие|какую|какой|какая|какое|какова|назови|перечисли)(?:\s+(.+?))?\s+(?:я\s+|мы\s+)?(?:просил\S*|попросил\S*|велел\S*|сказал\S*|продиктовал\S*|диктовал\S*)(?:\s+(?:тебя|тебе|вас|вам))?(?:\s+(?:запомнить|сохранить))?$/.exec(key)
  if (asked && (/запомн|сохран|продикт|дикт/.test(key))) {
    const about = (asked[1] ?? '').replace(/^(?:я|мы)$/, '')
    if (!about || /тариф|цен|стоимост|расценк|прайс/.test(about)) return { type: 'dictated', project: null, prices: Boolean(about) }
  }
  if (aboutMemory(key)) return { type: 'self', project }
  return null
}

/**
 * «Что у тебя с памятью», «ты обучаешься», «ты запоминаешь наши разговоры»,
 * «как работает твоя память» — a question about the memory itself, not about
 * something in it. The opening says so; whatever follows may only be more of
 * the same words («что у тебя с памятью, ты запоминаешь, обучаешься?»).
 * «Ты помнишь расценки» asks about a thing, not the memory, and is not one.
 */
const SELF_HEAD =
  /^(?:что (?:у тебя )?(?:с|со) (?:твоей )?памят\S*|как (?:у тебя )?(?:работает )?(?:твоя )?память|(?:у тебя )?есть (?:ли )?(?:у тебя )?(?:долговременная )?память|ты (?:вообще )?(?:что нибудь |что то )?(?:запоминаешь|обучаешься|учишься|сохраняешь (?:наши )?(?:разговоры|беседы)|помнишь (?:прошлые|предыдущие|наши) (?:разговоры|сессии|беседы))|(?:сохраняется ли|сохраняется) (?:твоя )?(?:память|разговор))(?=\s|$)/
const SELF_TAIL = new Set(
  ('ты тебя у и или а ну вообще ли что нибудь то нет да как с со твоей твоя память памятью есть долговременная работает ' +
    'запоминаешь обучаешься учишься помнишь сохраняешь сохраняется наши разговоры беседы сессии между сессиями разговорами запусками после перезапуска').split(' '),
)
function aboutMemory(key) {
  const m = SELF_HEAD.exec(key)
  // «… по проекту Юг-Трансфер» names whose recent conversations to count (parseQuery's `project`).
  return Boolean(m) && ` ${key.slice(m[0].length)} `.replace(PROJECT_MENTION, ' ').split(' ').filter(Boolean).every((w) => SELF_TAIL.has(w))
}

// ------------------------------------------------------------------ answers

const oneLine = (s, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const sentence = (s) => {
  const t = oneLine(s, 220).replace(/[.!?…]+$/u, '')
  return t ? `${t}.` : ''
}
const day = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** Join whole items until the spoken limit; what does not fit is counted, not cut in the middle. */
function pack(items, max = SPOKEN_MAX) {
  let out = ''
  let used = 0
  for (const it of items) {
    if (!it) continue
    if (out && out.length + it.length + 1 > max) break
    out = out ? `${out} ${it}` : it
    used++
  }
  const left = items.filter(Boolean).length - used
  return left > 0 ? `${out} И ещё записей: ${left}.` : out
}

/**
 * A task as it stands, in the model's own statuses (no migration): one with no step done yet is a plan
 * («запланирована»), an interrupted or failed one carries its blocker in lastError.
 */
const statusOf = (t) => (t.status === 'active' && !t.done?.length ? 'запланирована' : (STATUS_WORD[t.status] ?? t.status))

const next_of =(t) => oneLine(t.next) || oneLine(t.pending?.[0])

/** The task a spoken «continue» would pick up, or why it is not clear. */
function pickTask(mem, project, now) {
  const open = mem.tasks.list({ open: true, limit: 50 })
  const pool = project ? open.filter((t) => t.project === project) : open
  if (!pool.length) return { none: true }
  const byProject = new Map()
  for (const t of pool) if (!byProject.has(t.project)) byProject.set(t.project, t)
  const heads = [...byProject.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  if (heads.length > 1 && Date.parse(heads[0].updatedAt) - Date.parse(heads[1].updatedAt) < AMBIGUOUS_MS) {
    return { ask: heads.map((t) => t.project) }
  }
  void now
  return { task: heads[0] }
}

const askWhich = (projects) => `Работа шла над несколькими проектами: ${projects.map((p) => PROJECT_NAME[p] ?? p).join(' и ')}. Над каким продолжим?`

function describeTask(t) {
  const parts = [`Последняя работа по проекту ${PROJECT_NAME[t.project] ?? t.project}: ${sentence(t.goal)}`]
  parts.push(`Статус: ${statusOf(t)}${t.stage ? `, этап «${oneLine(t.stage, 80)}»` : ''}.`)
  if (t.done?.length) parts.push(`Записано как выполненное: ${sentence(t.done.slice(-2).join('; '))}`)
  else parts.push('Выполненных шагов не записано.')
  if (t.lastError && ['failed', 'interrupted'].includes(t.status)) parts.push(`Блокер: ${sentence(t.lastError)}`)
  const nx = next_of(t)
  parts.push(nx ? `Следующий согласованный шаг: ${sentence(nx)}` : 'Следующий шаг не согласован.')
  return parts
}

function aboutMe(deps) {
  const { kb, facts } = deps
  const items = []
  const name = facts?.get?.()
  if (name) items.push(`Вас зовут ${name.name}.`)
  const rows = kb.list({ project: 'shared', limit: 100 }).filter((r) => r.project === 'shared' && r.verified && r.topic === 'пользователь' && !(name && r.id === name.id))
  for (const r of rows.slice(0, 8)) items.push(sentence(r.answer))
  const prefs = kb.list({ project: 'shared', limit: 100, kind: 'preference' }).filter((r) => r.project === 'shared' && r.verified && r.topic !== 'пользователь')
  for (const r of prefs.slice(0, 3)) items.push(sentence(`Предпочтение: ${r.answer}`))
  const waiting = kb.list({ project: 'shared', limit: 100, confidence: 'unverified' }).filter((r) => r.project === 'shared').length
  if (!items.length) {
    return { answer: waiting ? `О вас я пока ничего подтверждённого не сохранил. Неподтверждённых записей: ${waiting}, я не считаю их фактами.` : 'О вас я пока ничего не сохранил.', ids: [] }
  }
  if (waiting) items.push(`Ещё есть неподтверждённые записи, ${waiting}; фактами я их не считаю.`)
  return { answer: pack(items), ids: [name?.id, ...rows.map((r) => r.id)].filter(Boolean) }
}

function aboutProject(deps, project) {
  const { kb, mem } = deps
  if (!project) return { answer: 'О каком проекте: JARVIS или Юг-Трансфер?', ids: [] }
  const own = kb.list({ project, limit: 200 }).filter((r) => r.project === project && r.verified)
  const facts = own.filter((r) => ['fact', 'note', 'self'].includes(r.kind)).slice(0, 3)
  const decisions = own.filter((r) => r.kind === 'decision').slice(0, 4)
  const limits = own.filter((r) => ['constraint', 'rule'].includes(r.kind)).slice(0, 3)
  const task = mem.tasks.current(project)
  const name = PROJECT_NAME[project]
  const items = []
  if (facts.length) items.push(`${name}: ${facts.map((r) => sentence(r.answer)).join(' ')}`)
  else items.push(`Описания проекта ${name} я не сохранил.`)
  if (decisions.length) items.push(`Решения: ${decisions.map((r) => sentence(r.answer)).join(' ')}`)
  if (limits.length) items.push(`Ограничения: ${limits.map((r) => sentence(r.answer)).join(' ')}`)
  if (task) items.push(...describeTask(task))
  else items.push('Открытой задачи по проекту нет.')
  return { answer: pack(items), ids: [...facts, ...decisions, ...limits].map((r) => r.id), found: Boolean(facts.length || decisions.length || limits.length || task) }
}

function stopped(deps, q, now) {
  const p = pickTask(deps.mem, q.project, now)
  if (p.ask) return { answer: askWhich(p.ask), ids: [] }
  if (p.none) {
    const scope = q.project ? ` по проекту ${PROJECT_NAME[q.project]}` : ''
    return { answer: `Незавершённых задач${scope} я не нашёл, поэтому не знаю, на чём мы остановились.`, ids: [] }
  }
  return { answer: pack(describeTask(p.task)), ids: [], found: true }
}

function nextTask(deps, q, now) {
  const p = pickTask(deps.mem, q.project, now)
  if (p.ask) return { answer: askWhich(p.ask), ids: [] }
  if (p.none) return { answer: 'Открытых задач нет, следующий шаг мне неизвестен.', ids: [] }
  const t = p.task
  const nx = next_of(t)
  const where = `По проекту ${PROJECT_NAME[t.project] ?? t.project}, задача: ${sentence(t.goal)}`
  return { answer: nx ? `${where} Следующий согласованный шаг: ${sentence(nx)}` : `${where} Следующий шаг не согласован.`, ids: [], found: true }
}

/** A decision on the topic asked: most of its words, and not another object than the one named («по Север-17» is not «по Запад-5»). */
const onTopic = (want, objects, r) => overlap(want, `${r.question} ${r.answer}`) >= 0.5 && sameObject(objects, `${r.question} ${r.answer} ${r.topic}`)

function decisions(deps, q) {
  const { kb } = deps
  if (!q.project) {
    // Decisions of two projects are not blended into one list.
    const all = kb.list({ project: null, limit: 200 }).filter((r) => r.verified && ['decision', 'constraint'].includes(r.kind) && r.project !== 'shared')
    const want = q.topic ? stems(q.topic) : []
    const hits = want.length ? all.filter((r) => onTopic(want, q.objects, r)) : all
    const projects = [...new Set(hits.map((r) => r.project))]
    if (projects.length > 1) return { answer: `Решения есть по нескольким проектам: ${projects.map((p) => PROJECT_NAME[p]).join(' и ')}. По какому рассказать?`, ids: [] }
    q = { ...q, project: projects[0] ?? null }
    if (!q.project) return { answer: q.topic ? `Подтверждённого решения по теме «${oneLine(q.topic, 60)}» не найдено.` : 'Подтверждённых решений не найдено.', ids: [] }
  }
  const rows = kb.list({ project: q.project, limit: 200 }).filter((r) => r.project === q.project && r.verified && ['decision', 'constraint'].includes(r.kind))
  const want = q.topic ? stems(q.topic) : []
  const hits = (want.length ? rows.filter((r) => onTopic(want, q.objects, r)) : rows).slice(0, q.recent ? 3 : 6)
  const topic = q.topic ? ` по теме «${oneLine(q.topic, 60)}»` : ''
  if (!hits.length) return { answer: `По проекту ${PROJECT_NAME[q.project]}${topic} подтверждённого решения не найдено.`, ids: [] }
  const items = hits.map((r) => `${day(r.updatedAt)} ${sentence(r.answer)}`.trim())
  return { answer: pack([`Решения по проекту ${PROJECT_NAME[q.project]}${topic}:`, ...items]), ids: hits.map((r) => r.id) }
}

function openTasks(deps, q) {
  const open = deps.mem.tasks.list({ open: true, limit: 50 }).filter((t) => !q.project || t.project === q.project)
  if (!open.length) return { answer: 'Незавершённых задач нет.', ids: [] }
  const items = open.slice(0, 8).map((t) => `${PROJECT_NAME[t.project] ?? t.project}: ${sentence(`${t.goal}, ${statusOf(t)}`)}`)
  return { answer: pack([`Незавершённых задач: ${open.length}.`, ...items]), ids: [], found: true }
}

/** The last work session before this moment, as [from, to] in ms, or null. */
function lastSession(mem, now) {
  const rows = mem.episodes.recent({ limit: 500 })
  if (!rows.length) return null
  const times = rows.map((e) => Date.parse(e.createdAt)).filter((n) => Number.isFinite(n)).sort((a, b) => b - a)
  if (!times.length) return null
  let to = times[0]
  // Work still going on (the latest event is recent) belongs to this session: «last time» is the one before it.
  const fresh = now - to < SESSION_GAP_MS
  let from = to
  let i = 0
  const closeSession = () => {
    from = to = times[i]
    for (; i + 1 < times.length && times[i] - times[i + 1] < SESSION_GAP_MS; i++) from = times[i + 1]
    i++
  }
  closeSession()
  if (fresh) {
    if (i >= times.length) return null
    closeSession()
  }
  return [from, to]
}

function changed(deps, q, now) {
  const s = lastSession(deps.mem, now)
  if (!s) return { answer: 'Прошлой рабочей сессии в памяти я не нашёл, сравнивать не с чем.', ids: [] }
  const [from, to] = s
  const inside = (iso) => {
    const n = Date.parse(iso)
    return n >= from && n <= to + 1000
  }
  const items = []
  const scope = (p) => !q.project || p === q.project
  for (const t of deps.mem.tasks.list({ open: false, limit: 100 }).filter((x) => scope(x.project) && inside(x.updatedAt)).slice(0, 4)) {
    items.push(`${PROJECT_NAME[t.project] ?? t.project}: задача «${oneLine(t.goal, 80)}», ${statusOf(t)}.`)
  }
  for (const r of deps.kb.list({ project: null, limit: 200 }).filter((x) => x.verified && ['decision', 'constraint'].includes(x.kind) && scope(x.project) && inside(x.updatedAt)).slice(0, 3)) {
    items.push(`${PROJECT_NAME[r.project] ?? r.project}: решение — ${sentence(r.answer)}`)
  }
  for (const e of deps.mem.episodes.recent({ limit: 200 }).filter((x) => ['result', 'error', 'fix'].includes(x.kind) && scope(x.project) && inside(x.createdAt)).slice(0, 3)) {
    items.push(`${PROJECT_NAME[e.project] ?? e.project}: ${e.kind === 'error' ? 'ошибка' : e.kind === 'fix' ? 'исправление' : 'результат'} — ${sentence(e.summary)}`)
  }
  const when = day(new Date(to).toISOString())
  if (!items.length) return { answer: `С прошлой сессии (${when}) в сохранённых данных изменений нет.`, ids: [] }
  return { answer: pack([`Что было в прошлой сессии (${when}):`, ...items]), ids: [], found: true }
}

/** Why the memory is off, as it is said: no paths and no error text, only what it means. */
function offReason(reason = '') {
  if (!reason || reason.startsWith('disabled')) return null
  if (reason.startsWith('knowledge.db is schema 1')) return 'база памяти в старой схеме и ждёт миграции'
  if (reason.startsWith('degraded')) return 'хранилище открыто, но не читается'
  return 'хранилище памяти не открылось'
}

/**
 * «Что у тебя с памятью»: the memory's state as it is now, each part read from
 * the base on its own — the store, the confirmed facts, what a new session
 * would be handed — so a part that fails is said to have failed and the rest
 * still answers. Nothing is claimed that was not read. `deps.state` is
 * carryOver.memoryState's verdict, for a memory that is off.
 */
function memoryStatus(deps, q, now) {
  const { kb, mem, facts, state } = deps
  if (!mem || !kb) {
    const why = offReason(state?.reason)
    return {
      answer: why
        ? `Долговременная память сейчас недоступна: ${why}. Пока это не исправлено, между сессиями ничего не сохраняется и прошлые разговоры мне не передаются.`
        : 'Долговременная память выключена: после конца разговора ничего не сохраняется, и новая сессия начинается без прошлого контекста.',
      ids: [],
      found: false,
    }
  }
  try {
    mem.episodes.recent({ limit: 1 })
    kb.stats()
  } catch {
    return { answer: 'Хранилище памяти открыто, но сейчас не читается: ни сохранённые факты, ни прошлые разговоры я сейчас не получаю.', ids: [], found: false }
  }
  const project = q.project ?? DEFAULT_PROJECT
  const items = ['Долговременная память включена, хранилище читается.']
  try {
    let name = null
    try {
      name = facts?.get?.() ?? null
    } catch {
      items.push('Ваше имя сейчас не читается из-за ошибки.')
    }
    const profile = profileRecords(kb).length
    const verified = kb.list({ confidence: 'verified', project, limit: 200 }).filter((r) => r.project === project || r.project === 'shared').length
    const waiting = kb.list({ confidence: 'unverified', project, limit: 200 }).filter((r) => r.project === project || r.project === 'shared').length
    const kept = [name && 'ваше имя', profile && `сведений о вас, подтверждённых вами: ${profile}`, `подтверждённых записей для проекта ${PROJECT_NAME[project]} и общих: ${verified}`].filter(Boolean)
    items.push(`Между сессиями сохраняется: ${kept.join('; ')}.`)
    if (waiting) items.push(`Ещё неподтверждённых кандидатов: ${waiting}; фактами я их не считаю.`)
  } catch {
    items.push('Сохранённые факты сейчас не читаются из-за ошибки базы.')
  }
  try {
    const pairs = recentPairs(mem, project, { now: () => new Date(now) }).length
    items.push(
      pairs
        ? `Из разговоров по проекту ${PROJECT_NAME[project]} за последние сутки новая сессия получит кратко последних реплик: ${pairs}.`
        : `Записей недавних разговоров по проекту ${PROJECT_NAME[project]} за последние сутки нет, поэтому новая сессия начнётся без контекста прошлого разговора.`,
    )
  } catch {
    items.push('Записи прошлых разговоров сейчас не читаются из-за ошибки базы.')
  }
  items.push('Сам по себе я не обучаюсь: в память попадает то, что вы просите запомнить и подтверждаете словом «да».')
  return { answer: pack(items), ids: [], found: true }
}

/**
 * Answer a question to the memory, or null when the phrase is not one (or the
 * memory cannot say). `deps`: `{ kb, mem, facts, state }`. A question about the
 * memory itself is answered even with the memory off — that it is off is the answer.
 * @returns {null | { answer: string, type: string, ids: number[] }}
 */
/** What was dictated and confirmed, word for word. Nothing is not a question for the model: it would only guess. */
function dictated({ kb }, { prices }, at) {
  const topics = prices ? [PRICE_TOPIC] : [PRICE_TOPIC, FACT_TOPIC]
  const rows = kb
    .list({ confidence: 'verified', status: 'active', project: 'shared', limit: 200 })
    .filter((r) => r.project === 'shared' && topics.includes(r.topic) && r.verified && !(r.expiresAt && Date.parse(r.expiresAt) <= at))
  if (!rows.length) return { answer: prices ? 'Подтверждённых тарифов в памяти нет.' : 'Подтверждённых продиктованных записей в памяти нет.', ids: [] }
  const out = []
  const ids = []
  let used = 0
  for (const r of rows) {
    if (used + r.answer.length > SPOKEN_MAX) break
    out.push(r.answer.replace(/[.\s]+$/u, ''))
    ids.push(r.id)
    used += r.answer.length
  }
  const left = rows.length - out.length
  return { answer: `${out.join('. ')}.${left ? ` И ещё записей: ${left}.` : ''}`, ids }
}

// ---- a question a dictated, confirmed fact answers exactly: told from the base, with no model to reword a figure
const ASKS = /^(?:какая|какой|какое|какие|какую|какова|каков|каковы|сколько|почем|назови|скажи|напомни|покажи|перечисли|цена|цены|цену|тариф|тарифы|стоимость|расценки|прайс|прейскурант|ценовая)(?:\s|$)/
const ABOUT_PRICE = /(?:^|\s)(?:цен\S*|тариф\S*|стоимост\S*|расценк\S*|прайс\S*|прейскурант\S*|почем|стоит|стоят|за\s+(?:километр|км)|сколько\s+бер\S*)(?=\s|$)/
/** A sum to work out, or a thing that changes: the stored figures are for the model to use, not the answer. */
const WORK = /(?:^|\s)(?:рассчит\S*|посчит\S*|пересчит\S*|расчет\S*|поездк\S*|маршрут\S*|заказ\S*|будет|сейчас|сегодня|завтра|вчера|из|через)(?=\s|$)/
/** What a question says about asking, not about what: none of it has to be in the record. */
const ASKING = ['как', 'сколь', 'поче', 'назов', 'наз', 'скаж', 'напомн', 'покаж', 'перечисл', 'цен', 'тариф', 'стоим', 'стои', 'расцен', 'прайс', 'прейск', 'полит', 'сетк', 'рубл', 'кило', 'бер', 'наш', 'мои', 'мой', 'текущ', 'действ', 'подтв', 'сохран', 'запомн', 'пожал']
const sameName = (t) => t.replace(/белоруссии|белоруссия|белоруссию|беларуси|беларусь/g, 'беларусь')

function lookup({ kb }, text, at) {
  const key = sameName(questionKey(text).replace(ADDRESS, ''))
  if (!key || key.length > 160 || !ASKS.test(key) || WORK.test(key)) return null
  const price = ABOUT_PRICE.test(key)
  const rest = stems(key).filter((s) => !ASKING.some((a) => s.startsWith(a) || a.startsWith(s)))
  if (!price && rest.length < 2) return null
  const rows = kb
    .list({ confidence: 'verified', status: 'active', project: 'shared', limit: 200 })
    .filter((r) => r.project === 'shared' && r.topic === (price ? PRICE_TOPIC : FACT_TOPIC) && r.verified && !(r.expiresAt && Date.parse(r.expiresAt) <= at))
    .filter((r) => !rest.length || overlap(rest, sameName(questionKey(`${r.question} ${r.answer}`))) === 1)
  // A fact is one fact: two that fit are for someone to choose between, not for this to pick.
  if (!rows.length || (!price && rows.length > 1)) return null
  const out = []
  const ids = []
  let used = 0
  for (const r of rows) {
    if (used + r.answer.length > SPOKEN_MAX) break
    out.push(r.answer.replace(/[.\s]+$/u, ''))
    ids.push(r.id)
    used += r.answer.length
  }
  if (!out.length) return null
  const left = rows.length - out.length
  return { answer: `${out.join('. ')}.${left ? ` И ещё записей: ${left}.` : ''}`, type: 'lookup', ids, found: true }
}

export function answerQuery(deps, text, { now = () => new Date() } = {}) {
  const q = parseQuery(text)
  if (!q) {
    if (!deps?.kb || !deps?.mem) return null
    try {
      return lookup(deps, text, now().getTime())
    } catch {
      return null
    }
  }
  if (q.type === 'self') {
    try {
      const r = memoryStatus(deps ?? {}, q, now().getTime())
      return { answer: r.answer, type: q.type, ids: r.ids, found: r.found }
    } catch {
      return null
    }
  }
  if (!deps?.kb || !deps?.mem) return null
  try {
    const at = now().getTime()
    if (q.type === 'dictated') {
      const r = dictated(deps, q, at)
      return { answer: r.answer, type: q.type, ids: r.ids, found: r.ids.length > 0 }
    }
    const r =
      q.type === 'me' ? aboutMe(deps)
      : q.type === 'project' ? aboutProject(deps, q.project)
      : q.type === 'stopped' ? stopped(deps, q, at)
      : q.type === 'next' ? nextTask(deps, q, at)
      // The objects as said: the parsed topic has lost the hyphen of «Север-17».
      : q.type === 'decisions' ? decisions(deps, { ...q, objects: objectIds(text) })
      : q.type === 'open' ? openTasks(deps, q)
      : changed(deps, q, at)
    return r.answer ? { answer: r.answer, type: q.type, ids: r.ids, found: r.found ?? r.ids.length > 0 } : null
  } catch {
    return null
  }
}
