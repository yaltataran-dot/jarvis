/**
 * Sub-stage 5.8: what JARVIS says and understands about plans and task graphs. Pure functions (tests, no I/O).
 * The owner talks to ONE assistant: no helper names, routes or internal codes are spoken unless the owner asks for details.
 * The decisions themselves (rights, limits, tokens, one-time approval) are the hub's; this module only words and classifies.
 */
const clip = (value, n) => {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s
}
export function plural(n, one, few, many) {
  const a = Math.abs(n) % 100, b = a % 10
  if (a > 10 && a < 20) return many
  return b === 1 ? one : b >= 2 && b <= 4 ? few : many
}
const steps = (n) => `${n} ${plural(n, 'шаг', 'шага', 'шагов')}` // «ещё 3 шага»
const ofSteps = (n) => `${n} ${plural(n, 'шага', 'шагов', 'шагов')}` // «из 3 шагов», «из 1 шага»
const NEURAL = /(?<![\p{L}\d])(?:gpt|chatgpt|codex|qwen|dot|antigravity|claude|дот(?:а|у|ом|е)?|кодекс(?:а|у|ом|е)?|квен(?:а|у|ом|е)?|клод(?:а|у|ом|е)?|джи-?пи-?ти)(?![\p{L}\d])/giu
const speakableGoal = (goal) => clip(String(goal ?? '').replace(NEURAL, 'помощник').replace(/https?:\/\/\S+/g, '').replace(/\/(?:api|var|opt|etc|root)\/\S*/g, '').replace(/[`*#_>]/g, ''), 110).replace(/[.!?…]+$/, '')

/** Short spoken presentation of a CHECKED plan: steps by their goals, nothing about who executes them. */
export function planOffer(plan, code = null, unverified = 0) {
  const nodes = plan?.nodes ?? []
  if (!nodes.length) return 'План пуст.'
  const listed = nodes.slice(0, 5).map((n, i) => `${i + 1}. ${speakableGoal(n.goal)}`).join('. ')
  const more = nodes.length > 5 ? ` И ещё ${steps(nodes.length - 5)}.` : ''
  return `План из ${ofSteps(nodes.length)}. ${listed}.${more}${unverified ? ` Независимая проверка результатов для ${unverified} ${plural(unverified, 'шага', 'шагов', 'шагов')} сейчас недоступна: они будут выполнены без неё.` : ''} ${code ? `Чтобы запустить, скажите «запускай план» и номер ${code}.` : 'Запустить? Скажите «запускай план».'} Или скажите «отмени план».`
}

/** Details only on an explicit request: who does what and what it costs in attempts. */
export function planDetails(plan) {
  const names = { gpt: 'GPT', qwen: 'Qwen', codex: 'Codex', dot: 'Дот' }
  const lines = (plan?.nodes ?? []).map((n, i) => `Шаг ${i + 1}: ${speakableGoal(n.goal)} — ${names[n.executor] ?? n.executor}${n.deps?.length ? `, после шага ${n.deps.map((d) => (plan.nodes.findIndex((x) => x.id === d) + 1)).join(' и ')}` : ''}${n.verify ? ', с независимой проверкой' : ''}.`)
  const cost = Object.entries(plan?.cost ?? {}).map(([id, c]) => `${names[id] ?? id}: до ${c}`).join(', ')
  return `${lines.join(' ')}${cost ? ` Запасено попыток: ${cost}.` : ''}`
}

const REASONS = {
  'verify-failed': 'результат не прошёл проверку',
  'verify-unclear': 'проверка не дала ясного ответа',
  'verify-suspect': 'результат выглядел подозрительно, я его не принял',
  'verify-unavailable': 'проверить результат сейчас некому',
  'verify-unknown': 'проверка прервалась',
  'node-timeout': 'шаг шёл слишком долго',
  'owner-cancelled': 'вы отменили',
  'cancel-timeout': 'отмена затянулась',
  'dependency-failed': 'не выполнен предыдущий шаг',
  'unknown-outcome': 'итог шага неизвестен после перезапуска',
}
export const reasonText = (code) => REASONS[code] ?? 'шаг не выполнен'

/** One breath of status: progress, what is going on now, what stopped. */
export function graphStatus(graph, panel = false) {
  const nodes = graph?.nodes ?? []
  const done = nodes.filter((n) => n.state === 'done').length
  const failed = nodes.filter((n) => n.state === 'failed')
  const running = nodes.filter((n) => n.state === 'running')
  if (graph?.status === 'paused') return `План приостановлен: готово ${done} из ${ofSteps(nodes.length)}. Скажите «продолжай план», чтобы возобновить.`
  if (graph?.status === 'cancelling') return 'Отменяю план, это займёт немного времени.'
  if (graph?.status === 'cancelled') return `План отменён. Готово ${done} из ${ofSteps(nodes.length)}.`
  if (graph?.status === 'done') return `План выполнен: ${done} из ${ofSteps(nodes.length)}.${panel ? ' Подробный результат в панели документов.' : ''}`
  if (graph?.status === 'partial' || graph?.status === 'failed') {
    const first = failed[0]
    return `План выполнен частично: ${done} из ${ofSteps(nodes.length)}.${first ? ` Остановилось: ${speakableGoal(first.goal)} — ${reasonText(first.reason)}.` : ''}${panel ? ' Подробности в панели документов.' : ''}`
  }
  const now = running[0] ? ` Сейчас: ${speakableGoal(running[0].goal)}.` : ''
  return `Идёт выполнение: готово ${done} из ${ofSteps(nodes.length)}.${now}`
}

/** What is said on its own when a graph is over for good (the same wording as the status of a finished graph). */
export const graphNotice = (graph, panel = false) => graphStatus(graph, panel)

const norm = (raw) => String(raw ?? '').normalize('NFKC').toLowerCase().replace(/[,!.?…«»"]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:джарвис|джервис|жарвис|jarvis)\s+/u, '')
const RUN = /^(?:(?:ну|давай|хорошо|да)\s+)*(?:запускай|запусти|запускаем|стартуй|подтверждаю)\s+(?:этот\s+)?план(?:\s+пожалуйста)?(?:\s+(?:номер\s+)?[0-9а-яё ]{1,40})?$/u
const REJECT = /^(?:нет|не надо|не нужно)$|^(?:(?:нет|не надо)\s+)?(?:отмени(?:ть)?|отклони(?:ть)?|не запускай|не надо)\s*(?:этот\s+)?(?:план)?$/u
const DETAILS = /^(?:покажи|расскажи|назови|скажи)\s+(?:детали|подробности)(?:\s+плана)?$|^(?:кто\s+(?:это\s+)?(?:делает|будет делать|выполняет)|что\s+(?:за\s+)?маршрут)/u
const PRESENT = /^(?:озвучь|покажи|расскажи|зачитай|какой)\s+(?:мне\s+)?(?:этот\s+|готовый\s+)?план$/u
const STATUS = /^(?:как\s+(?:дела|идут дела)\s+(?:с\s+)?(?:планом|заданием|задачей)|что\s+(?:с|по)\s+(?:планом|заданием)|статус\s+плана|как\s+там\s+план)$/u
const PAUSE = /^(?:приостанови|поставь\s+на\s+паузу|пауза)(?:\s+(?:план|задание))?$/u
const RESUME = /^(?:продолжай|продолжи|возобнови|сними\s+с\s+паузы)(?:\s+(?:план|задание))?$/u
const CANCEL = /^(?:останови|остановь|отмени|прекрати)\s+(?:выполнение\s+)?(?:запущенного\s+)?(?:плана|план|задание)$/u
const URGENT = /^(?:сделай|пусть)\s+(?:это\s+)?срочно(?:\s+пожалуйста)?$|^срочно$/u
const WEAK_YES = /^(?:да|давай|ага|угу|ок|окей|хорошо|согласен|согласна|подтверждаю|разрешаю)(?:\s+пожалуйста)?$/u

/**
 * Classifies one utterance about plans. Starting a plan needs an explicit phrase: a bare «да» (a TV, a third person, a stray word)
 * is 'weak-yes' and never starts anything. 'reject' and 'cancel' are always safe to act on.
 */
export function planIntent(raw) {
  if (typeof raw !== 'string' || raw.length > 120) return null
  const t = norm(raw)
  if (!t) return null
  // a question is not a command: «запускаем план?» starts nothing (status and details are questions by nature)
  const question = /[?？]\s*$/u.test(raw)
  if (RUN.test(t)) return question ? null : 'run'
  if (PRESENT.test(t)) return 'present'
  if (DETAILS.test(t)) return 'details'
  if (STATUS.test(t)) return 'status'
  if (question && (PAUSE.test(t) || RESUME.test(t) || CANCEL.test(t) || REJECT.test(t) || URGENT.test(t))) return null
  if (PAUSE.test(t)) return 'pause'
  if (RESUME.test(t)) return 'resume'
  if (CANCEL.test(t)) return 'cancel'
  if (REJECT.test(t)) return 'reject'
  if (URGENT.test(t)) return 'urgent'
  if (WEAK_YES.test(t)) return 'weak-yes'
  return null
}
export const WEAK_YES_REPLY = 'Чтобы запустить план, скажите «запускай план». Простое «да» я не принимаю — на случай, если это услышал кто-то другой.'

const UNITS = { один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9 }
const TEENS = { десять: 10, одиннадцать: 11, двенадцать: 12, тринадцать: 13, четырнадцать: 14, пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19 }
const TENS = { двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60, семьдесят: 70, восемьдесят: 80, девяносто: 90 }
/** The two-digit number the owner said after «запускай план» (digits or words), or null. Proves the offer was heard, not the page. */
export function runCode(raw) {
  if (typeof raw !== 'string' || /\d[,.]\d/.test(raw) || /[?？]\s*$/u.test(raw)) return null
  const m = /(?:план(?:\s+пожалуйста)?)\s+(?:номер\s+)?([0-9а-яё ]{1,40})\s*[.!]?$/u.exec(norm(raw))
  if (!m) return null
  const s = m[1].trim()
  if (/^\d{2}$/.test(s)) return Number(s)
  if (/^\d \d$/.test(s)) return Number(s.replace(' ', ''))
  const words = s.split(' ')
  if (words.length === 1 && TEENS[words[0]]) return TEENS[words[0]]
  if (words.length === 1 && TENS[words[0]]) return TENS[words[0]]
  if (words.length === 2 && TENS[words[0]] && UNITS[words[1]]) return TENS[words[0]] + UNITS[words[1]]
  return null
}
