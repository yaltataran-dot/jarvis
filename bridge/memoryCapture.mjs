/**
 * What the user says that is worth keeping — and what is not.
 *
 * A fact, a decision, a plan and a guess are four different things, and only the
 * first three may be kept as what they are:
 *
 *   profile     «обращайся ко мне на вы», «отвечай коротко», «моя цель — …»,
 *               «я предпочитаю …»: the user's own words about himself. Kept
 *               verified, in the shared place, under the topic «пользователь».
 *   decision    «для JARVIS оставляем текущую голосовую модель», «решили …»:
 *               kept as a decision of one project. A newer decision on the same
 *               matter replaces the older (which stays on record as superseded).
 *   next step   «завтра продолжим с проверки памяти»: kept as the open task's
 *               next step. It is a plan: nothing is marked as done by it.
 *   guess       «может быть, позже подключим другую модель»: kept as nothing.
 *               A guess neither becomes a decision nor replaces a confirmed one.
 *   remember    «запомни …»: learn.mjs files a candidate; it is read back and
 *               becomes verified only on the user's «да» (confirmRemember).
 *
 * Which project a decision or a plan belongs to is taken from the words; with no
 * project named it is taken from the one open task, if there is exactly one such
 * project, and otherwise the user is asked — a record is not filed under a guess.
 *
 * A save is reported only after it has been read back. A refusal (a credential,
 * a full queue, a broken base) is reported as one. Nothing here calls a model,
 * runs what it is given or changes a right: the text is data.
 */
import { KnowledgeError, questionKey } from './knowledge.mjs'
import { namedProject } from './memoryQuery.mjs'
import { overlap, stems } from './memoryText.mjs'

const PROJECT_NAME = { jarvis: 'JARVIS', 'yug-transfer': 'Юг-Трансфер' }

/** A hedge anywhere in the phrase makes it a guess, not a decision or a plan. */
const HEDGE = /(?:^|\s)(?:может\s*быть|возможно|наверное|наверно|вероятно|пожалуй|скорее\s+всего|не\s+факт|а\s+что\s+если|можно\s+было\s+бы|было\s+бы\s+(?:неплохо|здорово)|допустим|предположим|вдруг|если\s+получится|посмотрим)(?:\s|$)/iu
const LATER = /(?:^|\s)(?:когда-нибудь|как-нибудь|в\s+будущем|хорошо\s+бы|надо\s+бы|стоит\s+(?:ли|подумать))(?:\s|$)/iu

const REFERS = /^(?:мы\s+)?(?:решили|решено|решаем|договорились)\s+(?:по|насчёт|насчет|про|об?)\s/iu
const HEDGE_ALL =new RegExp(HEDGE.source, 'giu')
const LATER_ALL = new RegExp(LATER.source, 'giu')

const DECISION = new RegExp(
  String.raw`^(?:(?:для|по|в)\s+(?:проект\S*\s+)?(?:jarvis|джарвис\S*|юг[\s-]*трансфер\S*|yug[\s-]*transfer)[\s,:—-]+)?` +
    String.raw`(?:мы\s+)?((?:решили|решено|принято\s+решение|договорились|утвердили|утверждаем|утверждено|остаётся|остается|оставляем|оставим|` +
    String.raw`будем\s+использовать|используем|переходим\s+на|отказываемся\s+от|не\s+будем|больше\s+не|меняем|заменим|заменяем)(?=\s|$).*)$`,
  'iu',
)
const PROJECT_LEAD = /^(?:для|по|в)\s+(?:проект\S*\s+)?(?:jarvis|джарвис\S*|юг[\s-]*трансфер\S*|yug[\s-]*transfer)[\s,:—-]+/iu

const NEXT_STEP = [
  /^(?:завтра|послезавтра|потом|позже|в\s+следующий\s+раз|на\s+следующей\s+неделе)[\s,:—-]+(?:мы\s+)?(?:продолжим|продолжаем|начн[её]м|займ[её]мся|сделаем|проверим|будем\s+делать)\s*(?:с\s+|со\s+)?(.+)$/iu,
  /^следующий\s+(?:шаг|этап)[\s,:—-]+(?:это\s+|будет\s+)?(.+)$/iu,
  /^(?:в\s+следующий\s+раз|дальше|потом)[\s,:—-]+(?:надо|нужно|будем)\s+(.+)$/iu,
]

const ADDRESS = /^(?:обращайся|обращайтесь|говори|общайся)\s+(?:ко\s+мне|со\s+мной|мне)\s+на\s+(ты|вы)$/iu
const STYLE = /^(?:отвечай|говори|пиши|объясняй)(?:\s+мне)?\s+(коротко|кратко|подробно|развернуто|развёрнуто|простыми\s+словами|без\s+лишних\s+слов|по\s+делу)$/iu
const LANGUAGE = /^(?:общайся|говори|отвечай)\s+(?:со\s+мной|мне|ко\s+мне)?\s*на\s+(русском|английском|русском\s+языке|английском\s+языке)$/iu
const GOAL = /^моя\s+(?:долгосрочная\s+)?цель[\s:—-]+(?:это\s+)?(.{4,})$/iu
const PREFERENCE = /^я\s+предпочитаю\s+(.{3,})$/iu

const FIELD = Object.freeze({
  address: { kind: 'fact', question: 'Как ко мне обращаться?' },
  style: { kind: 'preference', question: 'Какой стиль общения предпочитает пользователь?' },
  language: { kind: 'preference', question: 'На каком языке общаться с пользователем?' },
})

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/[.!?…]+$/u, '').trim()
const cap = (s) => (s ? s[0].toLocaleUpperCase('ru') + s.slice(1) : s)

/** The words of the phrase as they are matched: sentence punctuation gone, the case and «ё» kept for the answer. */
const forMatch = (text) =>
  String(text ?? '')
    .normalize('NFC')
    .replace(/[«»"“”()]+/g, ' ')
    .replace(/[,;:]+(?=\s)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:джарвис|jarvis)[\s,]+/iu, '')
    .replace(/^(?:а|ну|так|слушай|пожалуйста)\s+/iu, '')

/**
 * What a phrase is, if it is anything to keep.
 * @returns {null | { type: 'profile'|'decision'|'next'|'guess', field?: string, content: string, kind?: string, question?: string, project: string | null }}
 */
export function classify(text) {
  const heard = forMatch(text)
  if (!heard || heard.length > 400) return null
  const project = namedProject(text)

  let m = ADDRESS.exec(heard)
  if (m) return { type: 'profile', field: 'address', ...FIELD.address, content: `Обращаться на «${m[1].toLowerCase()}».`, project: null }
  m = STYLE.exec(heard)
  if (m) return { type: 'profile', field: 'style', ...FIELD.style, content: `Отвечать ${m[1].replace(/\s+/g, ' ').toLowerCase()}.`, project: null }
  m = LANGUAGE.exec(heard)
  if (m) return { type: 'profile', field: 'language', ...FIELD.language, content: `Общаться на ${m[1].startsWith('рус') ? 'русском' : 'английском'} языке.`, project: null }
  m = GOAL.exec(heard)
  if (m && !HEDGE.test(heard)) return { type: 'profile', field: 'goal', kind: 'fact', question: `Цель: ${tidy(m[1])}`, content: `Цель пользователя: ${tidy(m[1])}.`, project: null }
  m = PREFERENCE.exec(heard)
  if (m && !HEDGE.test(heard)) return { type: 'profile', field: 'preference', kind: 'preference', question: `Предпочтение: ${tidy(m[1])}`, content: `Пользователь предпочитает ${tidy(m[1])}.`, project: null }

  // Without «для JARVIS» in front and without the hedges, so «завтра, может быть, продолжим …» is still seen as a plan — said as a guess.
  const hedged = HEDGE.test(heard) || LATER.test(heard)
  const bare = heard.replace(PROJECT_LEAD, '').replace(HEDGE_ALL, ' ').replace(LATER_ALL, ' ').replace(/\s+/g, ' ').trim()
  for (const re of NEXT_STEP) {
    const n = re.exec(bare)
    if (n) return hedged ? { type: 'guess', content: tidy(n[1]), project } : { type: 'next', content: tidy(n[1]), project }
  }
  const d = DECISION.exec(bare)
  // «мы решили по голосовой модели» refers to a decision, it does not state one; «оставляем» alone is a fragment.
  if (d && !REFERS.test(bare) && bare.split(' ').length >= 2) {
    // The decision as the user said it, with a capital.
    const body = tidy(cap(bare.replace(/^мы\s+/iu, '')))
    return hedged ? { type: 'guess', content: body, project } : { type: 'decision', content: body, project }
  }
  // A decision-like hedge with no marker is just talk: nothing to keep, nothing to refuse.
  return null
}

const openProjects = (mem) => [...new Set(mem.tasks.list({ open: true, limit: 50 }).map((t) => t.project))]

/** The project a decision or a plan is about: named, else the only one with open work, else unknown (null). */
export function projectOf(mem, named) {
  if (named) return named
  const open = openProjects(mem).filter((p) => p !== 'shared')
  return open.length === 1 ? open[0] : null
}

/** What a decision is about: its content stems without the decision's own verbs («оставляем», «меняем», «решили»). */
const VERBS = ['остав', 'испол', 'меняе', 'замен', 'реши', 'догов', 'утвер', 'перех', 'отказ', 'буде', 'приня', 'больш']
const matter = (text) => stems(text).filter((s) => !VERBS.some((v) => s.startsWith(v)))

/** The question a new decision answers: the older decision's own, when it is about the same matter. */
function questionFor(kb, project, answer) {
  const want = matter(answer)
  // The same matter: at least two subject words in common, and half of each side's — «оставляем голосовую модель» and «меняем голосовую модель на новую».
  const shared = (r) => {
    const had = matter(r.answer)
    const n = want.filter((s) => had.includes(s)).length
    return n >= 2 && n / want.length >= 0.5 && n / had.length >= 0.5
  }
  const same = kb
    .list({ project, kind: 'decision', limit: 200 })
    .filter((r) => r.project === project && r.verified)
    .find(shared)
  return same?.question || `Решение: ${answer.slice(0, 80)}`
}

function saveRecord(kb, rec) {
  const entry = kb.add({ source: 'voice', ...rec, provenance: 'user-explicit' })
  const back = entry ? kb.get(entry.id) : null
  if (!back || back.status !== 'active' || back.answer !== entry.answer) throw new KnowledgeError('not-saved', 'the record could not be read back after it was written')
  return back
}

/**
 * Keep what the phrase says, if it is worth keeping.
 * @param {{ kb: object, mem: object }} deps
 * @returns {{ action: 'none' } | { action: 'saved' | 'unchanged' | 'replaced' | 'ask-project' | 'guess' | 'refused', type: string, ... }}
 */
export function capture(deps, text, { log = () => {} } = {}) {
  const { kb, mem } = deps
  const c = classify(text)
  if (!c) return { action: 'none' }
  try {
    if (c.type === 'guess') return { action: 'guess', type: 'guess', content: c.content }

    if (c.type === 'profile') {
      const before = kb.findExact(c.question, { project: 'shared' }).find((r) => r.verified && r.topic === 'пользователь')
      const back = saveRecord(kb, { kind: c.kind, project: 'shared', topic: 'пользователь', question: c.question, answer: c.content })
      const status = !before ? 'saved' : before.answer === c.content ? 'unchanged' : 'replaced'
      log(`[memory] profile ${c.field} -> ${status} #${back.id}`)
      return { action: status, type: 'profile', field: c.field, id: back.id, content: c.content }
    }

    event(log, 'intent', { type: c.type, project: c.project ?? 'unnamed', chars: c.content.length })
    const project = projectOf(mem, c.project)
    if (!project) {
      event(log, 'ask-project', { type: c.type })
      return { action: 'ask-project', type: c.type, content: c.content }
    }
    return c.type === 'decision' ? proposeDecision(deps, project, c.content, { log }) : saveNext(deps, project, c.content, { log })
  } catch (err) {
    const reason = err instanceof KnowledgeError ? err.code : 'error'
    event(log, 'refused', { type: c.type, reason })
    return { action: 'refused', type: c.type, reason }
  }
}

/**
 * A decision changes what JARVIS treats as settled, and a misheard one would replace a good one: it is read
 * back and kept only on the user's «да» (saveDecision). Nothing is written here.
 */
export function proposeDecision(deps, project, content, { log = () => {} } = {}) {
  const { kb } = deps
  const older = kb.findExact(questionFor(kb, project, content), { project }).find((r) => r.verified && r.project === project)
  event(log, 'confirm-asked', { type: 'decision', project, replaces: Boolean(older && older.answer !== content) })
  return { action: 'confirm', type: 'decision', project, content, replaces: older && older.answer !== content ? older.answer : null }
}

/** A next step: the open task's own, or a new task that holds nothing but the step. A plan, so no «да» is asked. */
export function saveNext(deps, project, content, { log = () => {} } = {}) {
  const { mem } = deps
  try {
    const open = mem.tasks.current(project)
    let task
    if (open) task = mem.tasks.step(open.id, { next: content })
    else task = mem.tasks.start({ project, goal: `Продолжить: ${content}`, next: content })
    const back = mem.tasks.get(task.id)
    if (!back || tidy(back.next) !== tidy(content)) throw new KnowledgeError('not-saved', 'the next step could not be read back')
    event(log, 'saved', { type: 'next', project, task: back.id, new: !open })
    return { action: 'saved', type: 'next', project, id: back.id, content, newTask: !open }
  } catch (err) {
    const reason = err instanceof KnowledgeError ? err.code : 'error'
    event(log, 'refused', { type: 'next', reason })
    return { action: 'refused', type: 'next', reason }
  }
}

/** One structured line per stage of a save: the stage and short facts, never the user's words. */
function event(log, name, fields = {}) {
  const rest = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')
  log(`[memory] event=${name}${rest ? ` ${rest}` : ''}`)
}

/**
 * Write a decision the user has confirmed. Time (created_at) and source (`voice:confirmed`) are kept
 * by the record itself; reported as saved only once it reads back.
 */
export function saveDecision(deps, { project, content }, { log = () => {} } = {}) {
  const { kb } = deps
  try {
    const question = questionFor(kb, project, content)
    const older = kb.findExact(question, { project }).find((r) => r.verified && r.project === project)
    const back = saveRecord(kb, { kind: 'decision', project, topic: 'решение', question, answer: content, source: 'voice:confirmed' })
    const status = !older ? 'saved' : older.answer === content ? 'unchanged' : 'replaced'
    event(log, 'saved', { type: 'decision', project, status, id: back.id })
    return { action: status, type: 'decision', project, id: back.id, content }
  } catch (err) {
    const reason = err instanceof KnowledgeError ? err.code : 'error'
    event(log, 'refused', { type: 'decision', reason })
    return { action: 'refused', type: 'decision', reason }
  }
}

/**
 * A «запомни …» the user has confirmed with «да»: its candidate (learn.mjs) becomes
 * verified as it stands, in the place it was filed — the project named, else the
 * profile. A confirmed record it was saved against (kb.confirm: the same question, or its
 * relatedId, in the same project) is superseded, so one fact keeps one confirmed value;
 * nothing else is changed. Reported as saved only once it reads back verified with the same words.
 */
export function confirmRemember(deps, { id, content }, { log = () => {} } = {}) {
  const { kb } = deps
  try {
    // A candidate the base was too busy to take: only the words exist so far (confirmedFacts.mjs).
    if (id === null || id === undefined) throw new KnowledgeError('busy', 'the candidate has not been written yet')
    const rec = kb.get(id)
    if (!rec || rec.status !== 'active') throw new KnowledgeError('not-found', 'the candidate is no longer there')
    const was = rec.verified
    // What the confirmation replaced, if it says; whether it was saved is read back below, not taken from it.
    const replaced = was ? [] : (kb.confirm(id)?.superseded ?? [])
    const back = kb.get(id)
    if (!back || !back.verified || back.status !== 'active' || back.answer !== rec.answer) throw new KnowledgeError('not-saved', 'the record could not be read back after it was confirmed')
    const status = was ? 'unchanged' : replaced.length ? 'replaced' : 'saved'
    event(log, 'saved', { type: 'remember', project: back.project, status, id: back.id, ...(replaced.length ? { replaced: replaced.join(',') } : {}) })
    return { action: status, type: 'remember', project: back.project, id: back.id, content: back.answer ?? content, replaced }
  } catch (err) {
    const reason = err instanceof KnowledgeError ? err.code : /locked|busy/i.test(String(err?.message ?? err)) ? 'busy' : 'error'
    event(log, 'refused', { type: 'remember', reason })
    return { action: 'refused', type: 'remember', reason }
  }
}

/** A «запомни …» declined with «нет»: its candidate is retired (kept on record, out of use), never erased. */
function declineRemember(deps, { id }) {
  try {
    if (deps.kb.get(id)?.status === 'active' && !deps.kb.get(id).verified) deps.kb.retire(id, 'пользователь отказался запоминать')
  } catch {
    // An unretired candidate stays unverified, so it is still never taken as a fact.
  }
}

/**
 * The candidate of a «запомни …» (learn.mjs), waiting for the user's «да» on the next turn — a new one, or
 * the same words already waiting in the same place. A conflict or a confirmed record is not offered.
 */
export function offerRemember(pending, learned) {
  if (learned?.type !== 'remember') return false
  if (learned.action !== 'candidate' && !(learned.action === 'duplicate' && learned.verified === false && learned.own)) return false
  pending.offer({ action: 'confirm', type: 'remember', id: learned.id, project: learned.project, content: learned.content })
  return true
}

/** Words that answer a read-back: exact, as for the page's own offers. */
const YES = new Set([
  'да', 'да сохрани', 'да сохранить', 'сохрани', 'сохранить', 'подтверждаю', 'да подтверждаю', 'верно сохрани',
  // As they were said to a read-back on 2026-10-29. questionKey has already made ё into е.
  'разрешаю', 'разрешаю запомнить', 'разрешаю сохранить', 'запомни', 'да запомни', 'запоминай', 'да запоминай',
  'верно', 'да верно', 'все верно', 'да все верно', 'правильно', 'да правильно', 'все правильно', 'да все правильно',
])
/** The user's word is a plain yes, whether or not anything waits for one. */
export const isYes = (text) => YES.has(questionKey(text))
const NO = new Set(['нет', 'не надо', 'не нужно', 'не сохраняй', 'не сохранять', 'отмена', 'отмени', 'стоп'])

const JARVIS_WORD = String.raw`(?:jarvis|джарвис\S*|ярвис\S*|жарвис\S*|джервис\S*)`
const PROJECT_REPLY = {
  jarvis: new RegExp(String.raw`^(?:(?:это|по|для|к|про|в)\s+)*(?:проект\S*\s+)?${JARVIS_WORD}$`, 'u'),
  'yug-transfer': /^(?:(?:это|по|для|к|про|в)\s+)*(?:проект\S*\s+)?(?:юг[\s-]*транс\S*|югтранс\S*|yug[\s-]*transfer|ю\s*в\s*трансфер)$/u,
}

/**
 * The project a user names in answer to «к какому проекту?»: the name alone, or with «по / для / это / проект».
 * Anything else — «да», a sentence, a question, two projects at once — is not an answer and gives null.
 */
export function projectReply(text) {
  const k = questionKey(text)
  if (!k || k.length > 60) return null
  const hit = Object.entries(PROJECT_REPLY).filter(([, re]) => re.test(k)).map(([p]) => p)
  return hit.length === 1 ? hit[0] : null
}

/**
 * The one operation waiting for the user's next word, kept per conversation (the bridge makes one for each
 * connected socket, so two sessions never see each other's). It is in one of two stages:
 *   project  «к какому проекту?» — the answer names it; «нет / отмена / стоп» drops it; anything else drops it
 *   confirm  «сохранить?»        — «да» saves, «нет» drops, anything else drops
 * It holds for one answer only and lapses after `ttlMs`, so a word said later about something else saves nothing.
 */
export function createPending({ ttlMs = 45_000, now = () => Date.now() } = {}) {
  let held = null
  const stageOf = (p) => (p.action === 'ask-project' ? 'project' : 'confirm')
  return {
    // An offer may carry its own `ttlMs`: a long read-back takes longer to hear.
    offer(p) {
      held = { ...p, stage: stageOf(p), at: now() }
    },
    peek: () => (held && now() - held.at <= (held.ttlMs ?? ttlMs) ? held : null),
    /** His word has arrived in time, and is settled only at the end of its turn: the wait is not to run out in between. */
    touch() {
      if (held && now() - held.at <= (held.ttlMs ?? ttlMs)) held.at = now()
    },
    /** @returns {null | { answer: 'yes' | 'no' | 'project' | 'other' | 'expired', pending: object, project?: string }} */
    resolve(text) {
      const p = held
      held = null
      if (!p) return null
      if (now() - p.at > (p.ttlMs ?? ttlMs)) return { answer: 'expired', pending: p }
      const k = questionKey(text)
      if (NO.has(k)) return { answer: 'no', pending: p }
      if (p.stage === 'project') {
        const project = projectReply(text)
        return project ? { answer: 'project', pending: p, project } : { answer: 'other', pending: p }
      }
      return { answer: YES.has(k) ? 'yes' : 'other', pending: p }
    },
  }
}

/**
 * One turn of the save dialogue, in the order the bridge needs it: settle what is waiting, else look at the
 * phrase afresh. The word that settles an operation is not read as a command of its own; a word that does not
 * settle it drops the operation and is then read as any new phrase.
 * @returns the capture result for this turn (`confirm` and `ask-project` are left waiting in `pending`)
 */
export function step(deps, pending, text, { log = () => {} } = {}) {
  const s = pending.resolve(text)
  if (s) {
    const p = s.pending
    if (s.answer === 'expired') {
      event(log, 'expired', { stage: p.stage, type: p.type })
      // A «да» that comes too late saves nothing, and the user is told so: left unsaid, the model would
      // answer it as an ordinary word («Принято») and read as a confirmation that never happened.
      if (YES.has(questionKey(text))) return { action: 'expired', type: p.type, content: p.content }
    } else if (s.answer === 'no') {
      event(log, 'declined', { stage: p.stage, type: p.type })
      if (p.type === 'remember') declineRemember(deps, p)
      return { action: 'declined', type: p.type, content: p.content }
    } else if (s.answer === 'yes') {
      event(log, 'confirmed', { type: p.type, project: p.project })
      return p.type === 'remember' ? confirmRemember(deps, p, { log }) : saveDecision(deps, p, { log })
    } else if (s.answer === 'project') {
      event(log, 'project-resolved', { type: p.type, project: s.project })
      const next = p.type === 'decision' ? proposeDecision(deps, s.project, p.content, { log }) : saveNext(deps, s.project, p.content, { log })
      if (next.action === 'confirm') pending.offer(next)
      return next
    } else event(log, 'dropped', { stage: p.stage, type: p.type })
  }
  const c = capture(deps, text, { log })
  if (c.action === 'confirm' || c.action === 'ask-project') pending.offer(c)
  return c
}

/** What the model is told happened, so JARVIS says it truthfully. Null when nothing did. */
export function captureNote(r, lang = 'ru') {
  if (!r || r.action === 'none') return null
  const project = PROJECT_NAME[r.project] ?? ''
  const say = (ru, en) => `(${lang === 'ru' ? ru : en})`
  switch (r.action) {
    case 'saved':
    case 'replaced':
    case 'unchanged': {
      const what =
        r.type === 'decision' ? `решение по проекту ${project}`
          : r.type === 'next' ? `следующий шаг по проекту ${project}`
            : r.type === 'remember' ? (project ? `подтверждённое знание по проекту ${project}` : 'подтверждённые сведения в профиле пользователя')
              : 'сведения о пользователе'
      const how = r.action === 'replaced' ? 'Оно заменило прежнее.' : r.action === 'unchanged' ? 'Такая запись уже была.' : r.type === 'next' ? 'Это план: ничего не выполнено.' : ''
      return say(
        `Служебно, не озвучивать дословно. Сохранено и перечитано из базы: ${what} — «${r.content}». ${how} Коротко подтверди это пользователю.`,
        `System note. Saved and read back: ${what} — "${r.content}". Confirm briefly.`,
      )
    }
    case 'deferred':
      return say(
        `Служебно. База памяти сейчас занята: подтверждение принято и сохранено на диске, но в базу запись ЕЩЁ НЕ внесена; она будет повторена автоматически. Скажи пользователю именно это, коротко и без технических слов; не говори, что сохранено.`,
        'System note. The memory is busy: his confirmation is kept on disk, but the record is NOT in yet and will be retried automatically. Say exactly that, briefly; do not say it was saved.',
      )
    case 'busy':
      return say(
        'Служебно. База памяти сейчас занята: из этой фразы ничего не записано. Скажи об этом честно и попроси повторить чуть позже.',
        'System note. The memory is busy: nothing from this phrase was written. Say so honestly and ask to repeat it shortly.',
      )
    case 'guess':
      return say(
        `Служебно. Пользователь высказал предположение: «${r.content}». Это не решение и не план, оно НЕ сохранено. Не говори, что запомнил; можешь предложить сказать «решили …», если это решение.`,
        `System note. The user voiced a guess: "${r.content}". It is not a decision and was NOT saved. Do not say you remembered it.`,
      )
    case 'confirm':
      return say(
        `Служебно. Пользователь высказал решение по проекту ${project}: «${r.content}».${r.replaces ? ` Оно заменит прежнее: «${r.replaces}».` : ''} Решение НЕ сохранено. Повтори его пользователю своими словами и спроси: «Сохранить это решение? Скажите да или нет.» Не говори, что запомнил.`,
        `System note. The user stated a decision for ${project}: "${r.content}".${r.replaces ? ` It would replace: "${r.replaces}".` : ''} NOT saved. Repeat it back and ask "Save this decision? Say yes or no." Do not say you remembered it.`,
      )
    case 'expired':
      return say(
        `Служебно. Время подтверждения истекло: пользователь ответил «да» слишком поздно на «${r.content}». Это НЕ сохранено. Скажи коротко и прямо, что время подтверждения истекло и запись не сохранена, и что нужно повторить «запомни», если это всё ещё нужно. Не говори «принято», «запомнил», «записано» или «сохранено».`,
        `System note. The confirmation timed out: the user said yes too late to "${r.content}". It was NOT saved. Say plainly that the confirmation expired and nothing was saved; to keep it they must ask again. Do not say accepted, remembered, recorded or saved.`,
      )
    case 'declined':
      return say(
        `Служебно. Пользователь отказался сохранять ${r.type === 'remember' ? 'это' : 'решение'}: ничего не записано как подтверждённое. Коротко скажи, что не запоминаешь.`,
        'System note. The user declined: nothing was written. Say briefly that you are not keeping it.',
      )
    case 'ask-project':
      return say(
        `Служебно. Пользователь сообщил ${r.type === 'decision' ? 'решение' : 'следующий шаг'}: «${r.content}», но проект не назван и не очевиден. НЕ сохранено. Коротко спроси: «К какому проекту это относится: JARVIS или Юг-Трансфер? Назовите проект.» Фраза запомнена на ближайший ответ: после названия проекта ты зачитаешь её и спросишь подтверждение.`,
        `System note. The user gave ${r.type === 'decision' ? 'a decision' : 'a next step'}: "${r.content}" with no clear project. NOT saved. Ask which project it belongs to.`,
      )
    case 'refused':
      return say(
        `Служебно. Сохранить не удалось (${r.reason}). Скажи пользователю честно, что запомнить не получилось; не утверждай, что запомнил.`,
        `System note. Saving failed (${r.reason}). Say honestly that it was not saved; do not claim it was.`,
      )
    default:
      return null
  }
}

// ------------------------------------------------------------------ forgetting

const FORGET = /^(?:(?:джарвис|jarvis)[\s,!.]+)?(?:пожалуйста[\s,]+)?(?:забудь(?:те)?|удали(?:те)?\s+из\s+памяти)(?:[\s,]+(?:что|про|о|об))?[\s,:—-]*(.*)$/iu
const THIS_ONE = /^(?:это|этот\s+факт|эту\s+запись|это\s+решение|эту\s+информацию|последн\S+(?:\s+(?:запись|факт))?|то,?\s+что\s+ты\s+(?:сейчас\s+)?сказал)$/iu

/**
 * «Забудь …»: find the one record meant and take it out of use. A record is
 * retired, never erased, and nothing related to it is touched — a decision's
 * task, the project's other facts and the name stay. If the words fit more than
 * one record, or none, nothing is changed and the user is told which.
 * `last` is what the previous answer was made from (ids), for «забудь этот факт».
 * @returns {null | { action: 'forgotten' | 'ambiguous' | 'none' | 'refused', ... }}
 */
export function forget(deps, text, { last = [], project = null, confirm = false } = {}) {
  const m = FORGET.exec(String(text ?? '').normalize('NFC').trim())
  if (!m) return null
  const what = tidy(m[1])
  const { kb } = deps
  try {
    let ids
    if (!what || THIS_ONE.test(what)) {
      ids = [...new Set(last)].filter((id) => kb.get(id)?.status === 'active')
      if (!ids.length) return { action: 'none', reason: 'nothing-to-point-at' }
    } else {
      const want = stems(what)
      if (!want.length) return { action: 'none', reason: 'empty' }
      const pool = kb.list({ project: project ?? null, limit: 200 })
      ids = pool.filter((r) => overlap(want, `${r.question} ${r.answer}`) >= 0.5 && (r.verified || r.provenance === 'extracted')).map((r) => r.id)
      // The words may name the record's own subject and nothing more («забудь, как меня зовут»).
      if (ids.length > 1) {
        const exact = pool.filter((r) => questionKey(r.question) === questionKey(what) || questionKey(r.answer) === questionKey(what)).map((r) => r.id)
        if (exact.length === 1) ids = exact
      }
    }
    if (!ids.length) return { action: 'none', reason: 'no-match' }
    if (ids.length > 1) {
      return { action: 'ambiguous', options: ids.slice(0, 4).map((id) => ({ id, text: tidy(kb.get(id)?.answer).slice(0, 80) })) }
    }
    const rec = kb.get(ids[0])
    // With confirm, one clear record is only PROPOSED for the archive: the owner hears its number and text and says «да»
    // (owner TZ 06.12.2026: no archiving by «забудь» without its own confirmation). Nothing changes here.
    if (confirm) return { action: 'propose', id: rec.id, text: tidy(rec.answer).slice(0, 160), project: rec.project }
    kb.retire(rec.id, 'забыто по просьбе пользователя')
    const back = kb.get(rec.id)
    if (back?.status === 'active') throw new KnowledgeError('not-saved', 'the record is still active')
    return { action: 'forgotten', id: rec.id, text: tidy(rec.answer).slice(0, 120), project: rec.project }
  } catch (err) {
    return { action: 'refused', reason: err instanceof KnowledgeError ? err.code : 'error' }
  }
}

/** What the model is told about a forget request. */
export function forgetNote(r, lang = 'ru') {
  if (!r) return null
  const say = (ru, en) => `(${lang === 'ru' ? ru : en})`
  switch (r.action) {
    case 'forgotten':
      return say(`Служебно. Запись убрана из памяти по просьбе пользователя: «${r.text}». Связанные записи не тронуты. Коротко подтверди.`, `System note. Record removed from use at the user's request: "${r.text}". Related records untouched. Confirm briefly.`)
    case 'propose':
      return r.readBack
        ? say(`Служебно. НИЧЕГО ещё не убрано. Произнеси дословно: «${r.readBack}», затем текст записи: «${r.text}», и спроси: «Отправить в архив? Да или нет?». Запись уйдёт в архив только после его «да»; из архива её можно вернуть.`,
          `System note. NOTHING removed yet. Say exactly: "${r.readBack}", then the record: "${r.text}", and ask yes or no. It is archived only on his yes and can be restored.`)
        : say('Служебно. Архивировать записи голосом можно только с сайта JARVIS. Ничего не убрано. Скажи об этом коротко.', 'System note. Archiving by voice works only on the JARVIS site. Nothing removed. Say so briefly.')
    case 'ambiguous':
      return say(
        `Служебно. Под слова пользователя подходит несколько записей: ${r.options.map((o) => `«${o.text}»`).join('; ')}. НИЧЕГО не удалено. Перечисли их коротко и спроси, какую именно забыть.`,
        `System note. Several records fit: ${r.options.map((o) => `"${o.text}"`).join('; ')}. NOTHING was removed. List them briefly and ask which one.`,
      )
    case 'none':
      return say('Служебно. Подходящей записи не найдено, ничего не удалено. Скажи об этом и попроси назвать, что именно забыть.', 'System note. No matching record; nothing removed. Say so and ask what exactly to forget.')
    default:
      return say(`Служебно. Убрать запись не удалось (${r.reason}). Скажи честно, что она осталась.`, `System note. Could not remove the record (${r.reason}). Say honestly that it remains.`)
  }
}
