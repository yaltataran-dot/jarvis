// Which project a delegated task belongs to — decided from evidence in the owner's words, never by a default.
// One project proven → it. Two proven, or none → the caller must ask the owner. The owner's explicit choice always wins.
// «helpers» and «jarvis» are not asked about: «helpers» is read together with the proven project, «jarvis» is only the code review tool.
export const ASKABLE = Object.freeze(['yug-transfer', 'tech'])

// Strong words prove a project. Weak words (мост, заказ, клиент, тест, код ...) also mean other things, so they never prove one alone.
// Whole words only: «протест» is not «тест», «мост» in «мостовой» is not the bridge.
const YUG_STRONG = /юг[\s\-\u2010-\u2015\u2212]{0,3}трансфер|ю\s{0,3}в\s{0,3}трансфер|южн\S{0,20}\s{1,3}трансфер|yug[\s\-\u2010-\u2015\u2212]{0,3}transfer|(?<!\p{L})(?:тариф\p{L}*|расценк\p{L}*|водител\p{L}*|диспетчер\p{L}*)(?!\p{L})/iu
const TECH_STRONG = /jarvis|джарвис|(?<!\p{L})(?:хаб\p{L}*|vps|codex|кодекс|github|гитхаб|деплой\p{L}*|ukb|qwen|пересобр\p{L}*|android|pull\s+request)(?!\p{L})/iu

const ALIASES = new Map([['юг-трансфер', 'yug-transfer'], ['yug-transfer', 'yug-transfer'], ['tech', 'tech'], ['техническая часть', 'tech'], ['jarvis', 'tech']])

/** @returns {{project: string, evidence: 'explicit'|'text'} | {ask: true, candidates: string[], reason: 'none'|'both'} | {error: 'bad-project'}} */
export function projectEvidence(task, explicit) {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    const value = ALIASES.get(String(explicit).trim().toLowerCase())
    return value ? { project: value, evidence: 'explicit' } : { error: 'bad-project' }
  }
  // Tool input is at most 2000 characters; the cut also bounds the regex work.
  const words = String(task ?? '').slice(0, 4000)
  const yug = YUG_STRONG.test(words)
  const tech = TECH_STRONG.test(words)
  if (yug && !tech) return { project: 'yug-transfer', evidence: 'text' }
  if (tech && !yug) return { project: 'tech', evidence: 'text' }
  return { ask: true, candidates: [...ASKABLE], reason: yug ? 'both' : 'none' }
}

/** What the model says to the owner when the project is not clear. */
export const CLARIFY_RU = 'Уточните проект: это задача по Юг-Трансферу (тарифы, заказы, клиенты) или по технической части JARVIS (сервер, код, помощники)?'
