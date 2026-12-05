/**
 * The scripted agent of JARVIS_TEST_AGENT=fake (agentQuery.mjs): no model, no network, the same answer every time.
 * It knows only what a model would: what was said in THIS session, and the service notes the bridge hands it.
 * So what it finds after a reload came from the memory. Markers in a phrase pick a misbehaviour:
 *   ОГОВОРКА  one figure of the read-back comes out wrong     ОБРЫВ  the read-back hangs until stopped
 */
import { randomUUID } from 'node:crypto'

const sessions = new Map()
const REMEMBER = /разрешаю запомнить|запомни/iu
const event = (text) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } })

export function query({ prompt, options = {} }) {
  const id = options.resume ?? randomUUID()
  const state = sessions.get(id) ?? { subject: '', heard: [], said: new Map() }
  sessions.set(id, state)
  const stop = { hit: false, wake: () => {} }

  const propose = async (args) => {
    const server = options.mcpServers?.jarvis_memory
    if (!server) return null
    const allowed = await options.canUseTool('mcp__jarvis_memory__remember_fact', args, {})
    if (allowed.behavior !== 'allow') return { isError: true }
    return server.instance._registeredTools.remember_fact.handler(args, {})
  }

  async function answer(question, note) {
    const asked = /(?:назови|какие|какая)\s.*тариф\S*\s+для\s+(\S+)/iu.exec(question)?.[1]
    if (asked) {
      const stem = asked.toLowerCase().slice(0, 4)
      const line = note.split('\n').find((l) => l.toLowerCase().includes(stem) && /рубл/.test(l))
      if (line) return `Из памяти: ${line.replace(/^.*?(?=[А-ЯЁ][а-яё]+:)/u, '').replace(/[»)]+$/u, '')}`
      for (const [k, v] of state.said) if (k.toLowerCase().startsWith(stem)) return `Из разговора: ${v}`
      return 'Такой записи в памяти нет, сэр.'
    }
    if (/просил запомнить/iu.test(question)) {
      const line = note.split('\n').find((l) => /^— (?!Вопрос).*₽/u.test(l))
      return line ? `Из памяти: ${line.replace(/^— /, '')}` : 'Такой записи в памяти нет, сэр.'
    }
    if (/рассчитай/iu.test(question)) return /Цены, подтверждённые|Что пользователь продиктовал/.test(note) ? `Считаю по памяти: ${(note.match(/^— .*(?:рубл|₽).*/gmu) ?? []).length} записей.` : 'Тарифов в памяти нет, сэр.'
    if (/Отложенная запись/.test(note)) return note.includes('Сохранено и перечитано') ? `Отложенная запись сделана, сэр. Отвечаю на вопрос: ${question}.` : 'Отложенная запись не удалась, сэр.'
    if (/Сохранено и перечитано/.test(note)) return 'Сохранено, сэр.'
    if (/Сохранить не удалось/.test(note)) return 'Сохранить не удалось, сэр, запись не сделана.'
    if (/в базу запись ЕЩЁ НЕ внесена/.test(note)) return 'База занята, сэр: подтверждение принято, запись будет сделана автоматически.'
    if (/Время подтверждения истекло/.test(note)) return 'Время подтверждения вышло, не сохранено.'
    const subject = /тариф\S*\s+для\s+(\S+)/iu.exec(question)?.[1]
    if (subject && !REMEMBER.test(question)) {
      state.subject = subject[0].toUpperCase() + subject.slice(1)
      state.heard = []
      return 'Слушаю, сэр.'
    }
    if (REMEMBER.test(question) && state.heard.length) {
      const content = `${state.subject}: ${state.heard.join(' ')}`
      state.said.set(state.subject, content)
      state.heard = []
      const r = await propose({ category: 'price', subject: state.subject, content })
      if (r?.isError) return 'Не сохранено, сэр.'
      const spoken = (/ОГОВОРКА/.test(question) ? content.replace('сорок', 'пятьдесят') : content)
        .replace(/₽\/км/g, 'рублей за километр').replace(/\b30\b/g, 'тридцать').replace(/\b40\b/g, 'сорок').replace(/\b55\b/g, 'пятьдесят пять')
      if (/ОБРЫВ/.test(question)) {
        await new Promise((res) => {
          stop.wake = res
        })
      }
      return `Читаю обратно: ${spoken}. Подтвердите, и это уйдёт в память.`
    }
    if (/рубл|₽/iu.test(question)) {
      state.heard.push(question)
      return 'Записываю, сэр.'
    }
    if (/НИЧЕГО не записал/.test(note)) return 'Ничего не сохранено, сэр.'
    if (/^(?:да|да подтверждаю)$/iu.test(question)) return 'Принято, сэр.'
    return `Отвечаю на вопрос: ${question}.`
  }

  async function* run() {
    yield { type: 'system', subtype: 'init', session_id: id, mcp_servers: Object.keys(options.mcpServers ?? {}).map((name) => ({ name, status: 'connected' })) }
    for await (const m of prompt) {
      const content = String(m.message.content)
      const parts = content.split('\n\n')
      const question = parts.filter((p) => !p.startsWith('(')).pop() ?? ''
      const note = parts.filter((p) => p !== question).join('\n')
      stop.hit = false
      const failure = /ЛИМИТ/.test(question) ? { status: 429, text: 'API Error: 429 rate_limit' } : /ОШИБКА/.test(question) ? { status: 500, text: 'API Error: 500 server' } : null
      if (failure) {
        yield { type: 'result', subtype: 'success', is_error: true, api_error_status: failure.status, result: failure.text, session_id: id, total_cost_usd: 0 }
        continue
      }
      if (/ЗАВИСЛО/.test(question)) await new Promise((res) => { stop.wake = res })
      if (/МЕДЛЕННО/.test(question)) await new Promise((res) => { stop.wake = res; setTimeout(res, 4000) })
      if (/ДЛИННО/.test(question) && !stop.hit) {
        const sentences = Array.from({ length: 8 }, (_, i) => `Это длинный ответ, предложение номер ${i + 1}, в нём достаточно слов, чтобы его было слышно несколько секунд.`)
        let said = ''
        for (const line of sentences) {
          if (stop.hit) break
          yield event(`${line} `)
          said += `${line} `
          await new Promise((res) => setTimeout(res, 120))
        }
        yield stop.hit
          ? { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id, total_cost_usd: 0, errors: [] }
          : { type: 'result', subtype: 'success', is_error: false, result: said, session_id: id, total_cost_usd: 0 }
        continue
      }
      if (/разрешаю запомнить|запомни/iu.test(question) && state.heard.length && options.mcpServers?.jarvis_memory) {
        const block = { type: 'tool_use', id: `t${Date.now()}`, name: 'mcp__jarvis_memory__remember_fact', input: {} }
        yield { type: 'assistant', message: { content: [block] } }
        await new Promise((res) => setTimeout(res, 900))
        yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: block.id }] } }
        await new Promise((res) => setTimeout(res, 900))
      }
      const text = await answer(question, note)
      if (stop.hit) {
        yield { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id, total_cost_usd: 0, errors: [] }
        continue
      }
      yield event(text)
      yield { type: 'result', subtype: 'success', is_error: false, result: text, session_id: id, total_cost_usd: 0 }
    }
  }
  const it = run()
  it.interrupt = async () => {
    stop.hit = true
    stop.wake()
  }
  it.close = () => {}
  it.applyFlagSettings = async () => {}
  return it
}
