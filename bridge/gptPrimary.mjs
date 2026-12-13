import { createHash } from 'node:crypto'
import { projectEvidence, CLARIFY_RU } from './projectEvidence.mjs'

export function primaryMode(value = 'claude') {
  if (!['claude', 'gpt'].includes(value)) throw new Error('Invalid JARVIS_PRIMARY')
  return value
}

// A separate endpoint keeps older hubs from silently forwarding a private turn to Dot.
export async function queuePrimary({ hub, memory, owner, rules, id, text }) {
  if (!owner || !hub || rules.mode !== 'required' || rules.error)
    return 'Для GPT нужны доступ владельца, хаб и обязательные правила.'
  if (typeof id !== 'string' || !id || id.length > 200 || text.trim().length < 3 || text.length > 2000)
    return 'Нужен идентификатор запроса и вопрос от 3 до 2000 знаков.'
  const evidence = projectEvidence(text)
  if (evidence.reason === 'both') return CLARIFY_RU
  const project = evidence.project ?? 'helpers'
  const requestKey = 'primary.' + createHash('sha256').update(id).digest('hex')
  const pack = memory?.pack(text, 'gpt', 2000, { project })
  const response = await hub.call('POST', '/api/jobs/gpt-primary', {
    requestKey, type: 'text', agent: 'gpt', task: text, project, notify: true,
    ...(pack?.refs.length ? { memoryRefs: pack.refs, memoryPack: pack.text } : {}),
  })
  if (!response.ok || !response.body?.id)
    return 'Приём задания GPT не подтверждён. Проверьте очередь хаба.'
  if (response.status === 201 && pack?.refs.length) memory.offered(response.body.id, 'gpt', pack.refs)
  return 'Задание GPT в хабе. Ответ появится в карточке задания.'
}
