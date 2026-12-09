import { setState as changeState, fromLegacy, MAX_ATTEMPTS, TERMINAL, unknownOutcome } from './jobLifecycle.mjs'
import { queueRetry, recoverLease } from './jobQueue.mjs'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { WRITE_EFFECTS } from './agents/connectorGrants.mjs'
import { EMAIL, attachmentsMatch, extrasKey, recipientsOf, sentAttachments } from './mailFiles.mjs'

const ID = /^[a-z][a-z0-9_-]{0,31}$/
const TOOL = /^[\w./-]{1,410}$/
const FINAL = new Set(['expired', 'done', 'failed', 'cancelled', 'interrupted', 'limit', 'unauthorized'])
const isFinal = job => TERMINAL.includes(job.lifecycle?.state) || (FINAL.has(job.status) &&
  !(job.status === 'expired' && (job.lifecycle ?? fromLegacy(job)).state === 'REVIEW'))
export const composeTool = { id: 'document.compose', effect: 'read', permission: 'allowed',
  description: 'Assemble supplied plain-text parts into a document or letter, locally.',
  schema: { type: 'object', properties: { parts: { type: 'array', items: { type: 'string' } } }, required: ['parts'] } }
const DAY = 86_400_000
const APPROVAL_WINDOW = 15 * 60_000
const pastDeadline = job => Date.parse(job.createdAt) + DAY <= Date.now()

function bind(value, outputs) {
  if (Array.isArray(value)) return value.map(item => bind(item, outputs))
  if (!value || typeof value !== 'object') return value
  const entries = Object.entries(value)
  if (entries.length === 1 && entries[0][0] === '$result') {
    const id = value.$result
    if (typeof id !== 'string' || !Object.hasOwn(outputs, id)) throw new Error('Нет результата предыдущего этапа.')
    return outputs[id]
  }
  return Object.fromEntries(entries.map(([key, item]) => [key, bind(item, outputs)]))
}

function validate(steps) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 8) throw new Error('Допустимо от одного до восьми этапов.')
  const previous = new Set()
  const check = value => {
    if (!value || typeof value !== 'object') return
    if (Object.hasOwn(value, '$result')) {
      if (Object.keys(value).length !== 1 || !previous.has(value.$result)) throw new Error('Ссылка должна указывать на уже заданный этап.')
      return
    }
    for (const item of Object.values(value)) check(item)
  }
  // The maximum JSON size is enforced by the HTTP handler. Keep deeply nested input out of the scheduler.
  for (const step of steps) {
    if (!step || !ID.test(step.id ?? '') || previous.has(step.id) || !TOOL.test(step.tool ?? '')
        || !['read', ...WRITE_EFFECTS].includes(step.effect) || !step.args || typeof step.args !== 'object' || Array.isArray(step.args))
      throw new Error('Некорректный этап поручения.')
    check(step.args)
    previous.add(step.id)
  }
  return steps.map(({ id, tool, effect, args }) => ({ id, tool, effect, args }))
}

/**
 * A JARVIS letter: one explicit recipient, optional copies (cc, bcc), a subject, plain text and optional files
 * (owner TZ 07.12.2026, item 4). The files arrive here already as references to bytes the hub keeps (mailFiles.mjs):
 * the approval is bound to those exact bytes. A file given any other way is refused, never dropped silently.
 */
const MAIL_MISPLACED = ['attachment', 'files', 'file']
const present = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)
const FILE_REF = (f) => f && typeof f === 'object' && /^[a-f0-9]{64}$/.test(f.sha256 ?? '') && typeof f.filename === 'string'
  && typeof f.mime_type === 'string' && Number.isInteger(f.size) && f.size > 0 && f.base64 === undefined

function gmailArgs(args) {
  if (MAIL_MISPLACED.some((k) => present(args?.[k]))) throw new Error('Вложение передано в неверном виде: письмо не отправлено.')
  const { to, subject, body } = args
  if (typeof to !== 'string' || to.length > 254 || !EMAIL.test(to)
      || typeof subject !== 'string' || !subject.trim() || subject.length > 200 || /[\r\n\x00-\x1f]/.test(subject)
      || typeof body !== 'string' || !body.trim() || body.length > 40_000)
    throw new Error('Для письма нужны один адрес, тема и текст в допустимом формате.')
  const cc = recipientsOf(args.cc)
  const bcc = recipientsOf(args.bcc)
  if (cc.length + bcc.length > 20) throw new Error('В копии письма больше 20 адресов: письмо не отправлено.')
  const attachments = present(args.attachments) ? args.attachments : []
  if (!Array.isArray(attachments) || attachments.length > 5 || !attachments.every(FILE_REF))
    throw new Error('Вложение передано в неверном виде: письмо не отправлено.')
  return { to, ...(cc.length ? { cc: cc.join(', ') } : {}), ...(bcc.length ? { bcc: bcc.join(', ') } : {}), subject,
    payload: { mime_type: 'text/plain', body: { content: body } },
    ...(attachments.length ? { attachments: attachments.map(({ filename, mime_type, sha256, size }) => ({ filename, mime_type, sha256, size })) } : {}),
    // with files Gmail is asked for the sent structure too: the report says whether every file arrived (integrity)
    response_fields: attachments.length ? ['id', 'label_ids', 'payload'] : ['id', 'label_ids'] }
}

function matchesTool(tool, step) {
  if (tool.id === step.tool || tool.aliases?.includes(step.tool)) return true
  return step.effect === 'send' && tool.grant?.mailSent === true
    && tool.aliases?.includes('gmail.send_email')
    && (step.tool === 'gmail.send' || /^(?:mcp\/codex_apps\/|mcp__codex_apps__)?(?:gmail[._]{1,2})?_?send_email$/.test(step.tool))
}

function mailStep(step) {
  return step?.effect === 'send' && (step.tool === 'gmail.send'
    || /^(?:mcp\/codex_apps\/|mcp__codex_apps__)?(?:gmail[._]{1,2})?_?send_email$/.test(step.tool))
}

function mailDraft(job) {
  const plan = job.workflow
  const step = plan?.steps.find(mailStep)
  if (!step) return null
  const frozen = plan.confirmation?.mail ? plan.confirmation.args : null
  return { to: frozen?.to ?? plan.completedMail?.to ?? step.args.to,
    subject: frozen?.subject ?? plan.completedMail?.subject ?? step.args.subject,
    body: frozen?.payload?.body?.content ?? step.args.body, bodyFingerprint: plan.completedMail?.bodyFingerprint,
    // always recomputed from the letter itself: a key stored in an older format must not let a repeat through
    extras: extrasKey(frozen ?? step.args) }
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object')
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

function writeKey(action) {
  return createHash('sha256').update(stableJson([
    action.agent, action.mail ? 'gmail.send_email' : action.tool, action.effect, action.args,
  ])).digest('hex')
}

function sameMail(draft, args) {
  return draft && typeof args.subject === 'string' && typeof args.body === 'string'
    && draft.subject === args.subject && draft.extras === extrasKey(args)
    && (draft.body === args.body || draft.bodyFingerprint === createHash('sha256').update(args.body).digest('hex'))
}

export function selectTool(agents, step) {
  return agents.flatMap(agent => {
    if (!['ready', 'busy'].includes(agent.status) || !agent.underCap) return []
    return (agent.tools ?? []).filter(tool => matchesTool(tool, step) && tool.effect === step.effect
      && tool.permission === (step.effect === 'read' ? 'allowed' : 'confirmation-required'))
      .map(tool => ({ agent, tool }))
  }).sort((a, b) => Number(Boolean(a.agent.busy)) - Number(Boolean(b.agent.busy))
    || (a.tool.priority ?? 0) - (b.tool.priority ?? 0) || a.agent.queued - b.agent.queued)
}

const NO_FILES = { store(list) { if (present(list)) throw new Error('Вложения сейчас недоступны: письмо не отправлено.'); return [] }, wire: (args) => args }

export function createWorkflows({ state, save, inventory, spawnResearch, invoke, canLaunch = () => true, isShuttingDown = () => false, cancelChild = () => {}, files = NO_FILES, setState = changeState, initializeJob = job => setState(job, 'queued') }) {
  const active = new Set()
  const writes = state.workflowWrites ??= {}
  const now = () => new Date().toISOString()
  const get = id => state.jobs.find(job => job.id === id && job.workflow)
  const finish = (job, status, note, transitioned = false) => {
    if (!transitioned && TERMINAL.includes(job.lifecycle?.state)) return false
    const unknown = status === 'interrupted' && (job.workflow.dispatched || startedWrite(job))
    const alreadyReviewing = job.lifecycle?.state === 'REVIEW' && job.lifecycle.reason === 'unknown-outcome'
    if (!transitioned && !(unknown && alreadyReviewing) && !setState(job, status, unknown
      ? { state: 'REVIEW', reason: 'unknown-outcome', actor: 'recovery' } : undefined)) return false
    job.items[0].status = status
    job.note = note
    job.finishedAt = now()
    delete job.workflowWait
    job.announcedAt = null
    save()
    return true
  }
  function start(job, launch = false) {
    if (job.lifecycle?.state === 'RUNNING') return !launch && !job.lifecycleBlocked
    const launches = job.workflow.stepLaunches ?? 0
    if (launch && launches > MAX_ATTEMPTS) {
      job.notify = true
      if (setState(job, 'failed', { reason: 'attempts-exhausted' }))
        finish(job, 'failed', 'Достигнут предел попыток.', true)
      return false
    }
    if (!setState(job, 'queued', { state: 'RUNNING', reason: 'workflow-step' })) return false
    if (launch) job.workflow.stepLaunches = launches + 1
    return true
  }
  function review(job, reason = 'action-approval') {
    return start(job) && setState(job, 'waiting-confirmation', { reason })
  }
  function uncertain(job) {
    job.notify = true
    const effect = job.workflow.steps[job.workflow.next]?.effect
    finish(job, 'interrupted', effect === 'send'
      ? 'Подтверждение отправки не получено. Проверьте папку «Отправленные». Автоматического повтора не будет.'
      : 'Сервис не подтвердил изменение. Проверьте результат в самом сервисе. Автоматического повтора не будет.')
  }
  function startedWrite(job) {
    return Object.values(writes).some(write => write.jobId === job.id && write.status === 'started')
  }
  for (const job of state.jobs.filter(job => job.workflow)) {
    if (startedWrite(job)) {
      job.workflow.dispatched = true
      if (TERMINAL.includes(job.lifecycle?.state)) save()
      else uncertain(job)
    } else if (isFinal(job)) continue
    else if (unknownOutcome(job)) uncertain(job)
    else if (job.lifecycle?.state === 'RUNNING') {
      job.workflow.stepLaunches ??= 1
      recoverLease(job, now(), setState, true)
      save()
    }
  }

  // The owner's explicit «Отправь письмо» is the approval for one Gmail send (owner policy 2026-12-06).
  // Only a single-step workflow that is exactly one mail send qualifies; every other write still needs confirmation.
  function sendNowEligible(plan, sendNow) {
    return sendNow === true && plan.length === 1 && mailStep(plan[0])
  }

  function create(task, steps, { sendNow = false } = {}) {
    if (typeof task !== 'string' || !task.trim() || task.length > 2000) throw new Error('Нужен текст поручения.')
    const plan = validate(steps)
    const mails = plan.filter(mailStep)
    if (mails.length > 1) throw new Error('В одном поручении можно отправить только одно письмо: письмо не отправлено.')
    const [mail] = mails
    if (mail) {
      // checked before anything is kept: a bad copy address or file refuses the letter at once, with the reason
      recipientsOf(mail.args.cc)
      recipientsOf(mail.args.bcc)
      if (MAIL_MISPLACED.some((k) => present(mail.args[k]))) throw new Error('Вложение передано в неверном виде: письмо не отправлено.')
      const refs = files.store(mail.args.attachments)
      mail.args = Object.fromEntries(Object.entries(mail.args).filter(([key]) => ['to', 'subject', 'body', 'cc', 'bcc'].includes(key)))
      if (refs.length) mail.args.attachments = refs
    }
    const immediate = sendNowEligible(plan, sendNow)
    if (mail && typeof mail.args.to === 'string') {
      const recipient = mail.args.to.trim().toLowerCase()
      const related = state.jobs.filter(job => {
        const draft = mailDraft(job)
        return draft && String(draft.to).trim().toLowerCase() === recipient
      })
      const existing = related.find(job => job.workflow.dispatched || !isFinal(job))
        ?? related.find(job => job.status === 'done' && sameMail(mailDraft(job), mail.args))
      if (existing && immediate && existing.status === 'waiting-confirmation' && !existing.workflow.dispatched
          && existing.workflow.confirmation?.mail && sameMail(mailDraft(existing), mail.args))
        approve(existing.workflow.confirmation.code, 'send', true)
      if (existing) return existing
    }
    if (state.jobs.filter(job => job.workflow && !isFinal(job)).length >= 5) throw new Error('В очереди уже пять поручений.')
    const job = {
      id: `j-${now().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
      agent: 'jarvis', by: 'jarvis', type: 'text', count: 1, task, rulesProject: 'tech', theme: task.slice(0, 300),
      createdAt: now(), notify: true, status: 'queued', items: [{ n: 1, status: 'queued' }],
      workflow: { steps: plan, next: 0, outputs: {}, ...(immediate ? { sendNow: true } : {}) },
    }
    if (!initializeJob(job)) {
      throw Object.assign(new Error(job.lifecycleBlocked ?? 'Журнал переходов недоступен.'), { code: 'LIFECYCLE_UNAVAILABLE' })
    }
    state.jobs.push(job)
    save()
    return job
  }

  function tokenFor(job) {
    const plan = job.workflow
    const action = plan.confirmation
    const binding = [
      job.id, plan.next, action.code, action.until, action.tool, action.agent, action.policy, action.effect, action.args,
    ]
    if (action.revision !== undefined) binding.push(action.revision)
    return createHash('sha256').update(JSON.stringify(binding)).digest('hex')
  }

  /**
   * What an approval to send is bound to (owner TZ 06.12.2026): the draft id, its revision, the recipient, the subject,
   * the text and the attachments. Any change after the approval means a different letter: the approval no longer holds.
   */
  function fingerprintOf(job) {
    const action = job.workflow?.confirmation
    if (!action) return null
    const a = action.args ?? {}
    return createHash('sha256').update(JSON.stringify([
      job.id, action.revision ?? 0, a.to ?? null, a.subject ?? null, a.payload?.body?.content ?? a.body ?? null,
      a.attachments ?? a.payload?.attachments ?? null, action.tool, action.agent,
      // the copies too: an address added to cc or bcc after the approval is another letter (owner TZ 07.12.2026)
      ...(a.cc || a.bcc ? [a.cc ?? null, a.bcc ?? null] : []),
    ])).digest('hex')
  }

  /** False (and the approval withdrawn) when the frozen letter is no longer the one approved. */
  function stillApproved(job) {
    const action = job.workflow.confirmation
    if (!action?.approved) return false
    // An approval without its fingerprint (given before this check existed) is not trusted either (codex audit).
    if (action.approvedFingerprint && fingerprintOf(job) === action.approvedFingerprint) return true
    if (!review(job)) return false
    action.approved = false
    delete action.approvedFingerprint
    // A new revision: a token or an approval issued for the letter as it was can never apply again.
    action.revision = (action.revision ?? 0) + 1
    job.note = 'Письмо изменилось после разрешения. Прежнее разрешение аннулировано, нужно новое.'
    job.notify = true
    save()
    return false
  }

  function activeOffers(renew = false) {
    return state.jobs.filter(job => {
      const action = job.workflow?.confirmation
      return action && !action.approved && !job.workflow.dispatched && !startedWrite(job) &&
        !isFinal(job) && !pastDeadline(job) &&
        (job.status === 'waiting-confirmation' && action.until > Date.now() ||
          renew && ['waiting-confirmation', 'expired'].includes(job.status) && action.until <= Date.now())
    })
  }

  function nextCode() {
    let code
    do { code = String(randomInt(100000, 1000000)) }
    while (state.jobs.some(job => job.workflow?.confirmation?.code === code || job.workflow?.usedCodes?.includes(code)))
    return code
  }

  function completedMailMatch(action) {
    if (!action.mail) return false
    const args = { ...action.args, body: action.args.payload?.body?.content }
    return state.jobs.some(other => other.workflow?.completedMail
      && String(other.workflow.completedMail.to).toLowerCase() === String(action.args.to).toLowerCase()
      && sameMail(mailDraft(other), args))
  }

  function otherDispatch(job, action) {
    const key = writeKey(action)
    return state.jobs.some(other => other !== job && other.workflow?.confirmation
      && (other.workflow.dispatched || (!isFinal(other) && other.workflow.confirmation.approved))
      && writeKey(other.workflow.confirmation) === key)
  }

  function voiceOffer(renew = false, effect, subject) {
    const active = activeOffers()
    const offered = renew && !active.length ? activeOffers(true) : active
    if (offered.length !== 1) return { reason: offered.length ? 'ambiguous' : 'missing' }
    const job = offered[0]
    const action = job.workflow.confirmation
    if ((effect && action.effect !== effect) || (subject && (!action.mail
        || action.args.subject.trim().toLowerCase() !== subject.trim().toLowerCase()))) return { reason: 'different-action' }
    if (action.until <= Date.now()) {
      if (!renew || !setState(job, 'waiting-confirmation', { reason: 'renewed', actor: 'owner' }))
        return { reason: 'expired' }
      const code = nextCode()
      job.workflow.usedCodes = [...new Set([...(job.workflow.usedCodes ?? []), action.code, code])]
      action.code = code
      action.revision = (action.revision ?? 0) + 1
      action.until = Date.now() + APPROVAL_WINDOW
      delete action.approvedFingerprint
      delete job.finishedAt
      job.items[0].status = 'queued'
      job.note = null
      job.announcedAt = null
      save()
    }
    return { id: job.id, token: tokenFor(job), fingerprint: fingerprintOf(job), revision: action.revision ?? 0, effect: action.effect, alreadyAnnounced: Boolean(job.announcedAt), noticeId: `${job.id}-a${action.code}`, ...preview(job.id) }
  }

  function voiceDecision({ id, token, decision }) {
    const job = get(id)
    const action = job?.workflow.confirmation
    if (!action || action.approved || job.workflow.dispatched || typeof token !== 'string')
      return { reason: 'changed' }
    if (pastDeadline(job) || action.until <= Date.now()) return { reason: 'expired' }
    if (job.status !== 'waiting-confirmation' || tokenFor(job) !== token) return { reason: 'changed' }
    if (activeOffers().length !== 1) return { reason: 'ambiguous' }
    if (decision === 'reject') return cancel(id) ? { id } : { reason: 'changed' }
    if (decision !== 'approve') return { reason: 'changed' }
    const approved = approve(action.code, action.effect === 'send' ? 'send' : 'write', false, { id, token })
    return approved ? { id: approved } : { reason: 'changed' }
  }

  function approve(code, kind, ownerRequest = false, expect = null) {
    const job = state.jobs.find(j => !isFinal(j) && j.status === 'waiting-confirmation' && j.workflow?.confirmation?.code === code)
    if (!job || pastDeadline(job) || job.workflow.confirmation.until <= Date.now()) return null
    if (kind && kind !== (job.workflow.steps[job.workflow.next].effect === 'send' ? 'send' : 'write')) return null
    // An approval given for a letter the owner heard holds only for exactly that letter.
    if (expect && (expect.id !== job.id || expect.token !== tokenFor(job))) return null
    if (!setState(job, 'queued', { actor: 'owner', reason: 'approved' })) return null
    job.workflow.confirmation.approved = true
    job.workflow.confirmation.approvedFingerprint = fingerprintOf(job)
    // An owner-requested send reports its real result by voice; a spoken approval keeps the old silent path.
    job.notify = ownerRequest
    job.announcedAt = null
    save()
    return job.id
  }

  function advance(job, step, result, reply = {}) {
    const plan = job.workflow
    const final = plan.next + 1 === plan.steps.length
    if (final && (!start(job) || !setState(job, 'done', { intermediate: result }))) return
    plan.outputs[step.id] = result
    plan.next++
    delete plan.stepLaunches
    delete plan.child
    delete plan.excluded
    delete plan.retryAt
    delete job.workflowWait
    if (plan.confirmation && plan.dispatched) {
      const record = writes[writeKey(plan.confirmation)]
      if (record?.jobId === job.id) record.status = 'done'
    }
    delete plan.dispatched
    let sentTo = null
    let filesNote = ''
    if (plan.confirmation?.mail) {
      const { to, subject, payload, attachments, cc, bcc } = plan.confirmation.args
      plan.completedMail = { to, subject, bodyFingerprint: createHash('sha256').update(payload.body.content).digest('hex'), extras: extrasKey(plan.confirmation.args) }
      sentTo = to
      const copies = [cc, bcc].filter(Boolean).join(', ').split(', ').filter(Boolean).length
      const copiesNote = copies ? ` Копии: ${copies}.` : ''
      if (attachments?.length) {
        // what Gmail itself reports about the sent letter: every approved file under its name and size, or say so
        const match = attachmentsMatch(attachments, sentAttachments(reply.sentPayload))
        filesNote = (match === true ? ` Вложения (${attachments.length}) Gmail подтвердил: имена и размеры совпадают.`
          : match === false ? ` Внимание: Gmail сообщает другой состав вложений, чем был разрешён. Проверьте письмо в «Отправленных».`
          : ` Вложений: ${attachments.length}; их состав Gmail не вернул, проверьте письмо в «Отправленных».`) + copiesNote
      } else filesNote = copiesNote
    }
    delete plan.confirmation
    if (plan.next !== plan.steps.length) {
      save()
      return
    }
    job.notify = true
    job.items[0].text = step.effect === 'send' ? `Сервис подтвердил отправку. Идентификатор: ${result}.`
      : step.effect === 'read' ? result : `Сервис подтвердил действие. Ссылка или идентификатор: ${result}.`
    job.items[0].summary = step.effect === 'send'
      ? (sentTo ? `Письмо для ${sentTo} отправлено. Gmail подтвердил отправку.${filesNote}` : 'Сервис подтвердил отправку.')
      : step.effect === 'read' ? 'Поручение выполнено. Результат доступен в хабе.' : 'Сервис подтвердил изменение. Результат доступен в хабе.'
    finish(job, 'done', null, true)
  }

  async function run(job) {
    const plan = job.workflow
    const step = plan.steps[plan.next]
    if (['waiting-confirmation', 'expired'].includes(job.status)) {
      if (pastDeadline(job)) {
        if (setState(job, 'expired', { state: 'TIMEOUT', reason: 'deadline' })) {
          job.notify = false
          finish(job, 'expired', 'Истёк срок выполнения.', true)
        }
      } else if (job.status === 'waiting-confirmation' && plan.confirmation.until <= Date.now() &&
          setState(job, 'expired', { state: 'REVIEW', reason: 'expired' })) {
        job.notify = false
        finish(job, 'expired', 'Срок подтверждения действия истёк.', true)
      }
      return
    }
    if (!canLaunch(job)) return
    if (pastDeadline(job) || (plan.confirmation && plan.confirmation.until <= Date.now())) {
      job.notify = true
      finish(job, 'failed', 'Истёк срок выполнения. Проверьте подключение и разрешения.')
      return
    }
    if (plan.dispatched) return uncertain(job)
    if (job.lifecycle?.state === 'RETRY') {
      if (!queueRetry(job, now(), setState)) return
      plan.stepLaunches ??= 1
      save()
    }
    if (plan.child) {
      const child = state.jobs.find(x => x.id === plan.child)
      if (child && !isFinal(child)) return
      if (child?.status === 'done' && child.items[0]?.text) return advance(job, step, child.items[0].text)
      plan.excluded = [...new Set([...(plan.excluded ?? []), child?.agent].filter(Boolean))]
      plan.retryAt = Date.now() + 120_000
      delete plan.child
      save()
    }
    if (step.tool === composeTool.id && step.effect === 'read') {
      const { parts } = bind(step.args, plan.outputs)
      if (!Array.isArray(parts) || !parts.length || parts.some(p => typeof p !== 'string'))
        throw new Error('Для письма или отчёта нужны текстовые части.')
      const document = parts.join('\n\n')
      if (!document.trim() || document.length > 40_000) throw new Error('Подготовленный текст пуст или длиннее 40 000 знаков.')
      if (start(job, true)) return advance(job, step, document)
      return
    }
    const agents = await inventory(step.tool)
    if (isShuttingDown() || job.status !== 'queued' || !canLaunch(job)) return
    if (plan.retryAt && Date.now() >= plan.retryAt) {
      delete plan.excluded
      delete plan.retryAt
    }
    const candidates = selectTool(agents, step).filter(({ agent }) => !plan.excluded?.includes(agent.id)
      && (!plan.confirmation || agent.id === plan.confirmation.agent))
    const route = candidates.find(({ agent }) => !agent.busy)
    if (!route) {
      if (!candidates.length && !job.workflowWait) {
        if (job.lifecycle?.state !== 'PAUSED' &&
            !setState(job, 'queued', { state: 'PAUSED', reason: 'workflow-wait' })) return
        job.note = 'Ожидаю инструмент с необходимыми правами. Если сервис требует входа или разрешения, подключите его штатным способом.'
        job.workflowWait = true
        job.notify = true
        job.announcedAt = null
        save()
      }
      return
    }
    let args = bind(step.args, plan.outputs)
    if (step.effect !== 'read') {
      if (route.tool.grant?.mailSent && typeof step.args.to !== 'string') throw new Error('Адрес получателя должен быть указан явно.')
      if (!plan.confirmation) {
        if (route.tool.grant?.mailSent) args = gmailArgs(args)
        if (route.tool.grant?.denyArgs?.some(key => Object.hasOwn(args, key) && args[key] != null))
          throw new Error('Параметр записи запрещён политикой подключения.')
        const code = nextCode()
        plan.usedCodes = [...(plan.usedCodes ?? []), code]
        plan.confirmation = { code, args, agent: route.agent.id, tool: route.tool.id,
          effect: step.effect, policy: route.tool.policy, mail: route.tool.grant?.mailSent === true, app: route.tool.app, until: Date.now() + APPROVAL_WINDOW }
        if (plan.sendNow && plan.confirmation.mail && step.effect === 'send') {
          // Frozen exactly as a confirmed letter would be and dispatched on this same run;
          // the duplicate ledger and the «dispatched» guard below still apply.
          plan.confirmation.approved = true
          plan.confirmation.approvedFingerprint = fingerprintOf(job)
          plan.confirmation.ownerRequest = true
          delete job.workflowWait
          job.note = null
          save()
        } else {
          if (!review(job)) {
            delete plan.confirmation
            return
          }
          delete job.workflowWait
          job.notify = true
          job.note = null
          job.announcedAt = null
          save()
          return
        }
      }
      if (!plan.confirmation.approved || route.agent.id !== plan.confirmation.agent) return
      if (!stillApproved(job)) return
      if (plan.confirmation.policy !== route.tool.policy)
        throw new Error('После подтверждения изменились условия подключения. Запросите действие заново.')
      args = plan.confirmation.args
    }
    if (step.tool === 'research.public') {
      if (typeof args.task !== 'string' || args.task.trim().length < 3 || args.task.length > 2000)
        throw new Error('Укажите задачу исследования длиной от 3 до 2 000 знаков.')
      if (!start(job, true)) return
      save()
      spawnResearch(route.agent.id, args.task, job)
      return
    }
    const actionKey = plan.confirmation ? writeKey(plan.confirmation) : null
    const preventDuplicate = () => actionKey && (writes[actionKey] || completedMailMatch(plan.confirmation) || otherDispatch(job, plan.confirmation))
    if (preventDuplicate()) {
      job.notify = true
      finish(job, 'cancelled', 'Такое действие уже было передано сервису. Повторный вызов не выполнен.')
      return
    }
    // the letter as Gmail gets it: the approved files read again and checked byte for byte (throws: nothing is sent)
    const sendArgs = plan.confirmation?.mail ? files.wire(args) : args
    // Keep the legacy queued status while a step runs so workflow callers can still cancel it.
    if (!start(job, true)) return
    save()
    const seq = job.lifecycle?.seq
    const stillRunning = () => !isShuttingDown() && job.status === 'queued' && job.lifecycle?.seq === seq &&
      (!job.lease || Date.parse(job.lease.expiresAt) > Date.now())
    try {
      const result = await invoke(route.agent.id, { id: route.tool.id, effect: step.effect, policy: plan.confirmation?.policy, args: sendArgs, beforeCall() {
        if (!stillRunning() || (plan.confirmation && plan.confirmation.until <= Date.now())) return false
        if (step.effect !== 'read') {
          if (plan.dispatched || !plan.confirmation?.approved) return false
          // Checked again at the very moment of the call: nothing about the letter may differ from what was approved.
          if (!stillApproved(job)) return false
          if (preventDuplicate()) {
            job.notify = true
            finish(job, 'cancelled', 'Такое действие уже было передано сервису. Повторный вызов не выполнен.')
            return false
          }
          writes[actionKey] = { jobId: job.id, status: 'started' }
          plan.dispatched = true
          save()
        }
        return true
      } }, job)
      if (!stillRunning()) return
      if (result?.ok && typeof result.text === 'string') return advance(job, step, result.text, result)
      if (result?.refused && !plan.dispatched) {
        job.notify = true
        finish(job, 'failed', result.error)
        return
      }
      if (result?.unavailable && !plan.dispatched) return
      if (step.effect === 'read') {
        plan.excluded = [...new Set([...(plan.excluded ?? []), route.agent.id])]
        plan.retryAt = Date.now() + 120_000
        save()
        return
      }
      throw new Error(result?.error ?? 'Сервис не подтвердил выполнение действия.')
    } catch (error) {
      if (!stillRunning()) return
      if (plan.dispatched) {
        uncertain(job)
        return
      }
      if (!isFinal(job)) job.note = 'Ожидает восстановления подключения.'
    }
  }

  async function tick() {
    if (isShuttingDown()) return
    for (const job of state.jobs) {
      if (!job.workflow || isFinal(job) || active.has(job.id) ||
          job.workflow.dispatched || startedWrite(job) || !['queued', 'waiting-confirmation', 'expired'].includes(job.status)) continue
      active.add(job.id)
      void run(job).catch(error => {
        if (isShuttingDown()) return
        job.notify = true
        finish(job, 'failed', error.message)
      }).finally(() => {
        if (!isShuttingDown() && job.status === 'queued' && job.lifecycle?.state === 'RUNNING' &&
            (!job.lease || Date.parse(job.lease.expiresAt) > Date.now()) &&
            setState(job, 'queued', { state: 'PAUSED', reason: 'workflow-between-steps' })) save()
        active.delete(job.id)
      })
    }
  }

  function cancel(id) {
    const job = get(id)
    if (!job || isFinal(job) || job.status === 'expired' || job.workflow.dispatched || startedWrite(job)) return false
    if (!setState(job, 'cancelled', { actor: 'owner', reason: 'cancelled' })) return false
    if (job.workflow.child) cancelChild(job.workflow.child)
    job.notify = true
    finish(job, 'cancelled', 'Поручение отменено.', true)
    return true
  }

  function preview(id) {
    const job = get(id)
    if (job?.status !== 'waiting-confirmation' || pastDeadline(job) || job.workflow.confirmation.until <= Date.now()) return null
    const { args, until, mail, app, tool, effect } = job.workflow.confirmation
    const expiresAt = new Date(until).toISOString()
    return mail ? { to: args.to, ...(args.cc ? { cc: args.cc } : {}), ...(args.bcc ? { bcc: args.bcc } : {}), subject: args.subject, body: args.payload.body.content,
      ...(args.attachments ? { attachments: args.attachments.map(({ filename, size }) => ({ filename, size })) } : {}), expiresAt }
      : { app, tool, effect, args, expiresAt }
  }

  function inspect(id) {
    const job = get(id)
    if (!job) return null
    const plan = job.workflow
    const current = plan.steps[plan.next]
    return { id, status: job.status, note: job.note, waitingForTool: Boolean(job.workflowWait),
      step: plan.next, tool: current?.tool, effect: current?.effect,
      approved: Boolean(plan.confirmation?.approved), dispatched: Boolean(plan.dispatched) }
  }

  function resume(id) {
    const state = inspect(id)
    if (!state) return null
    const job = get(id)
    const confirmation = job.workflow.confirmation
    if (!isFinal(job) && !pastDeadline(job) && job.status === 'waiting-confirmation' && confirmation?.until > Date.now()) {
      return { ...state, confirmation: { code: confirmation.code, kind: confirmation.effect === 'send' ? 'send' : 'write' } }
    }
    void tick()
    return state
  }

  /** «Отправь письмо» about a saved letter: send the one pending draft without another question. */
  function sendPending(subject, heard = null) {
    const offer = voiceOffer(true, 'send', subject)
    if (!offer.id) return offer
    const job = get(offer.id)
    if (!job.workflow.confirmation.mail) return { reason: 'different-action' }
    // When the bridge presented a letter, «Отправь» is about THAT letter: same id and same token, or no send.
    if (heard?.id && (heard.id !== offer.id || heard.token !== offer.token)) return { reason: 'changed' }
    const id = approve(job.workflow.confirmation.code, 'send', true, heard?.id ? { id: offer.id, token: offer.token } : null)
    return id ? { id, to: offer.to, subject: offer.subject } : { reason: 'changed' }
  }

  return { create, approve, tick, cancel, preview, inspect, resume, voiceOffer, voiceDecision, sendPending, fingerprintOf }
}
