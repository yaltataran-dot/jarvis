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
