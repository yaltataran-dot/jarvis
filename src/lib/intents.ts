import { normalise } from './localAnswer'
import { STOP_ONLY } from './stopWords'

/**
 * What a spoken command can mean, in one place.
 *
 * Before this each command knew its own words: projectOpen.ts carried the
 * verbs, the project's name and its misheard forms in a handful of regular
 * expressions, and the next command would have carried its own. Here the
 * words are data — the verbs that mean an intent, the names a project is
 * called — and one parser turns a phrase into an intent and its parameters.
 * Every synonym reaches the same intent; none has a handler of its own.
 *
 * Only what exists is in here. There is one platform to open (Юг-Трансфер, its
 * address is the configuration's `YUG_URL`, not this file's) and one thing to
 * ask of it. A project or a command is added by adding a row, once the
 * application can do it.
 */

/** The projects the voice can name. */
export type ProjectId = 'yug-transfer'

/** What a phrase can ask for. */
export type IntentId = 'open-project'

/** A phrase understood: the intent and what it is about. */
export type Command = { intent: IntentId; project: ProjectId }

/**
 * The name of each project as it is heard. «Юг-Трансфер», «юг трансфер»,
 * «югтрансфер» — and the first word as the recogniser mishears it (every
 * form here was heard on jarvis.example.invalid, see tests/projectOpen.test.ts): Deepgram
 * gave «ю в трансфер», later «юх трансфер» and, in Latin letters,
 * «youthtransfer». `first` and `second` are regular-expression fragments; a
 * space inside one is optional ('ю ?в'). The second word is never mistaken:
 * only the first is — «трансфер» alone is not the project.
 */
export const PROJECTS: Record<ProjectId, { label: string; first: readonly string[]; second: readonly string[]; ending: string }> = {
  'yug-transfer': {
    label: 'Юг-Трансфер',
    first: ['юг', 'юк', 'юх', 'юго', 'ю ?в', 'ю ?г', 'ю', 'yug', 'ug', 'youth', 'you', 'yu'],
    second: ['трансфер', 'transfer'],
    ending: 'а?',
  },
}

/** The verbs that ask for an intent. Several words, one intent. */
const VERBS: Record<IntentId, readonly string[]> = {
  'open-project': [
    'открой(?:те)?',
    'покажи(?:те)?',
    'запусти(?:те)?',
    // «Перейди на Юг-Трансфер», «зайди в проект Юг-Трансфер».
    'перейди(?:те)?(?: (?:в|на))?',
    'зайди(?:те)?(?: (?:в|на))?',
  ],
}

/** What may stand between the verb and the project's name: «проект», «платформу», «панель управления»… */
const WHAT = '(?:(?:веб )?(?:проект|платформу|панель(?: управления)?|сайт|страницу|кабинет)(?: проекта| платформы)? )?'

/** The recogniser's rendering of his own name in front of the phrase — «Джарлиз», «Джарез» — which normalise() does not know to take off. */
const ADDRESS = /^(?:(?:джарвис|джарвиз|джарвес|джервис|жарвис|чарвис|джарви|джарлиз|джарлис|джарез|джарис|jarvis) )+/

/** A regular expression for a project's name as heard. */
const nameOf = (p: ProjectId): string => {
  const { first, second, ending } = PROJECTS[p]
  return `(?:(?:${first.join('|')}) ?(?:${second.join('|')})${ending})`
}

/** A regular expression for the verb of an intent, with the polite padding «мне» and «пожалуйста». */
const verbOf = (i: IntentId): string => `(?:${VERBS[i].join('|')})(?: мне)?(?: пожалуйста)?`

/** The phrase as heard: its punctuation and the polite padding gone but the name in front kept (see NAMED_FIRST). */
export const asHeard = (said: string): string =>
  said
    .toLowerCase()
    .replace(/ё/g, 'е')
    // Every dash a recogniser or a keyboard writes between «Юг» and «Трансфер»: - ‐ ‑ – — −
    .replace(/[.,!?;:«»"“”…()\-‐‑–—−]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:(?:джарвис|пожалуйста|ну) )+/, '')
    .replace(/(?: пожалуйста| сэр| джарвис)+$/, '')

/**
 * The phrase in the form the patterns read: as heard, his name in front taken
 * off, the page's fillers («ну», «а», «слушай») and its polite endings gone.
 */
export const normalizeCommand = (said: string): string => normalise(asHeard(said).replace(ADDRESS, ''))

/**
 * The parameters each intent takes and the values each may have, as the bridge
 * keeps them for the voice aliases (tests/voice-alias.contract.json is the
 * check that the two lists are one). A saved phrase is run only through this:
 * an intent not listed, a parameter not named here or a value not allowed is
 * not a command, whatever the bridge returned.
 */
export const INTENT_PARAMS: Record<IntentId, Record<string, readonly string[]>> = {
  'open-project': { project: Object.keys(PROJECTS) },
}

/** What a command is saved as: its intent's id and its parameters, nothing else. */
export const toRecord = (c: Command): { intent: IntentId; params: Record<string, string> } => ({ intent: c.intent, params: { project: c.project } })

/**
 * A command from what the bridge stored, or null: an unknown intent, a
 * parameter the intent does not have, a missing one or one with a value it does
 * not allow all come back as null — and the page goes on as if nothing had been
 * found.
 */
export function fromRecord(intent: unknown, params: unknown): Command | null {
  if (typeof intent !== 'string' || !Object.hasOwn(INTENT_PARAMS, intent)) return null
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return null
  const schema = INTENT_PARAMS[intent as IntentId]
  const given = params as Record<string, unknown>
  const keys = Object.keys(given)
  if (keys.length !== Object.keys(schema).length || keys.some((k) => !Object.hasOwn(schema, k))) return null
  const project = given.project
  if (typeof project !== 'string' || !schema.project.includes(project)) return null
  return { intent: intent as IntentId, project: project as ProjectId }
}

/** A command said back to the user: «открой проект Юг-Трансфер». */
export const describe = (c: Command): string => `открой проект ${PROJECTS[c.project].label}`

/**
 * Words that stop, refuse or answer: no phrase made of them is ever taught, and
 * none is given another meaning. The bridge keeps the same list; the contract
 * file has it for both.
 */
export const RESERVED_WORDS: readonly string[] = [
  'стоп', 'хватит', 'отмена', 'отмени', 'отбой', 'тихо', 'замолчи', 'молчи', 'достаточно', 'подожди', 'погоди', 'постой',
  'да', 'нет', 'stop', 'cancel', 'enough', 'quiet', 'wait',
]

/**
 * Whether a heard phrase is one that may be taught: two words, a few letters,
 * and not a stop, a refusal or an answer — those are never given another meaning.
 */
export function isTeachable(said: string): boolean {
  const heard = asHeard(said)
  const words = heard.split(' ')
  return heard.length >= 6 && words.length >= 2 && !STOP_ONLY.test(heard) && !words.every((w) => RESERVED_WORDS.includes(w))
}

type Pattern = { intent: IntentId; project: ProjectId; verbFirst: RegExp; nameFirst: RegExp }

/** Every intent × project the catalogue knows, compiled once. */
const PATTERNS: Pattern[] = (Object.keys(PROJECTS) as ProjectId[]).flatMap((project) =>
  (Object.keys(VERBS) as IntentId[]).map((intent) => ({
    intent,
    project,
    // «Открой проект Юг-Трансфер»: the verb, what it is, the name.
    verbFirst: new RegExp(`^${verbOf(intent)} ${WHAT}${nameOf(project)}(?: в браузере)?$`),
    // «Юг-Трансфер, открой проект»: the name first, which normalise() would take for the assistant being addressed;
    // said that way it is the project spoken of, and the model would only answer in words.
    nameFirst: new RegExp(`^${nameOf(project)} ${verbOf(intent)} проект$`),
  })),
)

/**
 * What a phrase asks for, or null. The bare «открой проект» is null on
 * purpose (it may be the assistant's own folder, and stays the model's), and
 * so is «Юг-Трансфер, открой блокнот»: a project is taken only when it is
 * named after the verb, or when its name opens the phrase and the verb and
 * «проект» follow.
 */
export function parseCommand(said: string): Command | null {
  const heard = asHeard(said).replace(ADDRESS, '')
  const normal = normalise(heard)
  for (const p of PATTERNS) {
    if (p.verbFirst.test(normal) || p.nameFirst.test(heard)) return { intent: p.intent, project: p.project }
  }
  return null
}

// -- the control panel ---------------------------------------------------------

/**
 * What a phrase asks of the control panel, shown over his core (PanelOverlay):
 * open it, close it and come back to the core, say what is in it, or open one
 * of its sections — and a tab inside one.
 *
 * The sections are not listed here. Their names come from the panel's own
 * registry (panelRegistry.ts, the panel's `registry.json`): the title, the
 * short label and the names it is also called. A section the panel adds is
 * understood the day it is published, with no row here.
 */
export type PanelCommand =
  | { kind: 'open' }
  | { kind: 'close' }
  | { kind: 'list' }
  | { kind: 'section'; path: string; title: string; tab: string | null; tabTitle: string | null }

/** The registry as the parser needs it: what panelRegistry.ts reads, structurally. */
export type PanelNames = {
  sections: ReadonlyArray<{ path: string; title: string; short: string | null; aliases: readonly string[]; tabs: ReadonlyArray<{ id: string; title: string; aliases: readonly string[] }> }>
}

const PANEL = '(?:панель управления|панель|панели управления|панели)'
/** The verbs of «open» the panel: the open-project verbs plus «верни панель». */
// «Открой панель Юг-Трансфер», «открой панель управления проекта Юг-Трансфер»: the project's name may follow.
const OPEN_PANEL = new RegExp(`^(?:${VERBS['open-project'].join('|')}|верни(?:те)?)(?: мне)? ${PANEL}(?: проекта)?(?: ${nameOf('yug-transfer')})?$`)
const CLOSE_VERB = '(?:закрой(?:те)?|скрой(?:те)?|убери(?:те)?|сверни(?:те)?|спрячь(?:те)?|выйди(?:те)? из)'
/** «Закрой панель», «убери проект»; the bare «закрой» only while the panel is up. */
const CLOSE_PANEL = new RegExp(`^${CLOSE_VERB}(?: мне)?(?: (?:эту |эту )?(?:${PANEL}|проект|платформу|${'(?:юг ?трансфер[а-я]*)'}))+$`)
const CLOSE_BARE = new RegExp(`^${CLOSE_VERB}(?: (?:ее|его|это|все))?$`)
/** «Вернись к ядру», «назад к ядру», «покажи ядро». */
const BACK_TO_CORE = /^(?:(?:вернись|вернуться|верни|назад|обратно|возврат)(?: (?:назад|обратно))?(?: (?:к|на|в))? (?:ядр[уоа]|главный экран|главному экрану|главн[уо]ю|джарвис[уа]?)|покажи ядро)$/
/** «Какие разделы есть в панели», «что есть в панели управления». */
const LIST = new RegExp(`^(?:какие (?:есть )?(?:разделы|вкладки)(?: есть)?(?: (?:в|у) ${PANEL})?(?: управления)?|что (?:есть|находится) (?:в|на) ${PANEL}|(?:перечисли|назови)(?: мне)? разделы(?: ${PANEL})?)$`)

/** The verbs that open a section. «Покажи» only with what it shows named («покажи раздел …»): «покажи заказы» stays a question. */
const SECTION_VERB = /^(?:открой(?:те)?|перейди(?:те)?(?: (?:в|во|на))?|зайди(?:те)?(?: (?:в|во|на))?|переключись(?: (?:в|во|на))?|покажи(?:те)?|проверь(?:те)?|посмотри(?:те)?)(?: мне)?(?: пожалуйста)? /
/** «Покажи», «проверь», «посмотри» open a section only when it is asked for as one, or with the panel up: «проверь заказы» alone stays a question. */
const LOOK_VERB = /^(?:покажи|проверь|посмотри)/
const NOUN = new Set(['раздел', 'раздела', 'разделе', 'вкладку', 'вкладка', 'вкладке', 'страницу', 'страница', 'секцию', 'экран'])
/** Words that may stand around a section's name without changing it: where it is, and the project's name. */
const AROUND = new Set([
  'в', 'во', 'на', 'из', 'к', 'панели', 'панель', 'управления', 'проекта', 'проект', 'платформы', 'юг', 'трансфер', 'трансфера', 'трансфере', 'югтрансфер', 'югтрансфере',
])

const words = (s: string): string[] => s.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9 ]+/g, ' ').split(' ').filter(Boolean)

/** Two words are one when they are the same word in another case: a long shared beginning («инстаграм», «инстаграме»). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  const short = Math.min(a.length, b.length)
  if (short < 4) return false
  let i = 0
  while (i < short && a[i] === b[i]) i++
  return i >= Math.max(4, short - 2)
}

/** Where a name (its words) is in the phrase's words: the index of its first word, or -1. */
function find(heard: string[], name: string[], taken: Set<number>): number {
  for (let i = 0; i + name.length <= heard.length; i++) {
    if (name.every((w, k) => !taken.has(i + k) && sameWord(heard[i + k], w))) return i
  }
  return -1
}

type Hit = { at: number; len: number }
/** The longest of a thing's names found in the phrase. */
function best(heard: string[], names: readonly string[], taken: Set<number>): Hit | null {
  let hit: Hit | null = null
  for (const n of names) {
    const w = words(n)
    if (!w.length) continue
    const at = find(heard, w, taken)
    if (at >= 0 && (!hit || w.length > hit.len)) hit = { at, len: w.length }
  }
  return hit
}

/**
 * What a phrase asks of the panel, or null. `open` says whether the panel is
 * up now: the bare «закрой» and a tab named alone («открой статистику») are
 * the panel's only then.
 */
export function parsePanelCommand(said: string, reg: PanelNames | null, o: { open: boolean }): PanelCommand | null {
  const heard = asHeard(said).replace(ADDRESS, '')
  const n = normalise(heard)
  if (BACK_TO_CORE.test(n) || CLOSE_PANEL.test(n) || (o.open && CLOSE_BARE.test(n))) return { kind: 'close' }
  if (OPEN_PANEL.test(n)) return { kind: 'open' }
  if (LIST.test(n)) return { kind: 'list' }
  if (!reg) return null
  const verb = SECTION_VERB.exec(n)
  if (!verb) return null
  const rest = words(n.slice(verb[0].length))
  if (!rest.length) return null
  const shows = LOOK_VERB.test(verb[0])
  const named = rest.some((w) => NOUN.has(w))
  if (shows && !named && !o.open) return null

  // The section, by the longest of its names; then a tab, of that section or, alone, of one section only.
  const taken = new Set<number>()
  let section: (typeof reg.sections)[number] | null = null
  let sHit: Hit | null = null
  for (const s of reg.sections) {
    const h = best(rest, [s.title, ...(s.short ? [s.short] : []), ...s.aliases], taken)
    if (h && (!sHit || h.len > sHit.len)) {
      section = s
      sHit = h
    }
  }
  if (sHit) for (let k = 0; k < sHit.len; k++) taken.add(sHit.at + k)
  let tab: { id: string; title: string } | null = null
  const tabOwners = section ? [section] : reg.sections
  const tabHits: Array<{ s: (typeof reg.sections)[number]; t: { id: string; title: string }; h: Hit }> = []
  for (const s of tabOwners) {
    for (const t of s.tabs) {
      const h = best(rest, [t.title, ...t.aliases], taken)
      if (h) tabHits.push({ s, t, h })
    }
  }
  if (tabHits.length) {
    tabHits.sort((a, b) => b.h.len - a.h.len)
    const top = tabHits[0]
    // A tab named without its section must be one section's only, and asked for as a tab or with the panel up.
    if (!section && (tabHits.some((x) => x.s !== top.s) || !(named || o.open))) return null
    section = top.s
    tab = top.t
    for (let k = 0; k < top.h.len; k++) taken.add(top.h.at + k)
  }
  if (!section) return null
  // Everything else said must be only where it is («в панели», «раздел», the project's name): «открой задачи на завтра» is not the section.
  if (rest.some((w, i) => !taken.has(i) && !NOUN.has(w) && !AROUND.has(w))) return null
  return { kind: 'section', path: section.path, title: section.title, tab: tab?.id ?? null, tabTitle: tab?.title ?? null }
}

// -- several panel steps in one phrase -----------------------------------------

/** Words that only join the steps of one request: «и», «потом», «затем», «а потом», «после этого». */
const JOINERS = new Set(['и', 'а', 'потом', 'затем', 'далее', 'после', 'этого', 'чего', 'тогда', 'сначала', 'еще', 'также', 'заодно'])
/** A word a step of the panel can begin with: its verbs, and the first word of «назад к ядру», «какие разделы…». */
const STEP_START = /^(?:открой|открыть|покажи|перейди|зайди|переключись|проверь|посмотри|закрой|скрой|убери|сверни|спрячь|выйди|вернись|вернуться|верни|назад|обратно|возврат|запусти|какие|перечисли|назови)(?:те)?$/

/** One step of the panel: a command of parsePanelCommand, or «открой проект Юг-Трансфер», which also puts it up. */
function panelStep(said: string, reg: PanelNames | null, open: boolean): PanelCommand | null {
  return parsePanelCommand(said, reg, { open }) ?? (parseCommand(said)?.intent === 'open-project' ? { kind: 'open' } : null)
}

/**
 * The steps a phrase asks of the panel, in order, or null when any part of it
 * is not the panel's: «открой панель Юг-Трансфер, проверь статистику инстаграм
 * и вернись к ядру» is open → Instagram/Статистика → close. A phrase of one
 * step is that step alone, as parsePanelCommand reads it.
 *
 * The phrase is cut where a step can begin (a verb, a joining word) and read
 * left to right, the longest part that is a step first; each step is read with
 * the panel as the steps before it leave it, so «проверь статистику» after
 * «открой панель» is the panel's even though the panel is still down now.
 */
export function parsePanelSequence(said: string, reg: PanelNames | null, o: { open: boolean }): PanelCommand[] | null {
  const heard = normalise(asHeard(said).replace(ADDRESS, ''))
  const w = heard.split(' ').filter(Boolean)
  if (!w.length) return null
  const cut = (i: number) => i === w.length || STEP_START.test(w[i]) || JOINERS.has(w[i]) || JOINERS.has(w[i - 1])
  const steps: PanelCommand[] = []
  let open = o.open
  let at = 0
  while (at < w.length) {
    while (at < w.length && JOINERS.has(w[at])) at++
    if (at >= w.length) break
    let found: { c: PanelCommand; end: number } | null = null
    for (let end = w.length; end > at; end--) {
      if (!cut(end)) continue
      let e = end
      while (e > at && JOINERS.has(w[e - 1])) e--
      if (e === at) continue
      const part = w.slice(at, e).join(' ')
      // After a step, a part without a verb is that kind of step again: «…, затем настройки», «а потом вкладку фото».
      const c = panelStep(part, reg, open) ?? (steps.length && !STEP_START.test(w[at]) ? panelStep(`открой ${part}`, reg, open) : null)
      if (c) {
        found = { c, end }
        break
      }
    }
    if (!found) return null
    steps.push(found.c)
    if (found.c.kind === 'open' || found.c.kind === 'section') open = true
    else if (found.c.kind === 'close') open = false
    at = found.end
    if (steps.length > 6) return null
  }
  return steps.length ? steps : null
}

/**
 * A section of the registry named in words or by its address — what the model
 * passes to the panel tool — and a tab of it, or null. The same names the
 * voice uses (title, short label, aliases), in any case.
 */
export function resolvePanelSection(
  reg: PanelNames,
  section: string | null | undefined,
  tab: string | null | undefined,
): { path: string; title: string; tab: string | null; tabTitle: string | null } | null {
  const pick = <T extends { title: string; aliases: readonly string[] }>(list: readonly T[], name: string, extra: (x: T) => string[] = () => []): T | null => {
    const heard = words(name)
    if (!heard.length) return null
    let top: T | null = null
    let len = 0
    for (const x of list) {
      const h = best(heard, [x.title, ...extra(x), ...x.aliases], new Set())
      if (h && h.len > len) {
        top = x
        len = h.len
      }
    }
    return top
  }
  let s: PanelNames['sections'][number] | null = null
  const name = (section ?? '').trim()
  if (name) s = reg.sections.find((x) => x.path === name) ?? pick(reg.sections, name, (x) => [...(x.short ? [x.short] : []), x.path.replace(/\//g, ' ')])
  const tabName = (tab ?? '').trim()
  if (!s && tabName) {
    // A tab alone: of one section only.
    const owners = reg.sections.filter((x) => x.tabs.some((t) => t.id === tabName) || pick(x.tabs, tabName))
    if (owners.length === 1) s = owners[0]
  }
  if (!s) return null
  if (!tabName) return { path: s.path, title: s.title, tab: null, tabTitle: null }
  const t = s.tabs.find((x) => x.id === tabName) ?? pick(s.tabs, tabName)
  return t ? { path: s.path, title: s.title, tab: t.id, tabTitle: t.title } : null
}
