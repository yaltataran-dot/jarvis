/**
 * Looking back over what happened and saying what could be better — as
 * PROPOSALS, never as changes.
 *
 * Reads episodes, lessons, skills and the knowledge; writes nothing, changes no
 * code, no prompt and no setting. Each proposal says what was seen, the
 * evidence (ids and counts, never the words of a conversation), what to change,
 * what it should give, the risk, how to check it and how to undo it. Acting on
 * one is a separate step a person takes.
 *
 * What it looks for:
 *   repeated-error      the same error signature again and again, with no verified fix
 *   fix-did-not-hold    a verified fix, and the error has come back since
 *   no-regression-test  a verified fix nothing tests
 *   missing-knowledge   the same question going to the model again and again
 *   repeated-request    the same request asked again within minutes (an answer that did not land)
 *   stale-knowledge     expired, due for review, or a candidate nobody looked at
 *   skill-to-verify     a hypothesis skill that keeps working
 *   skill-failing       a skill that fails more than it works
 */
const DAY = 86_400_000

export const THRESHOLDS = { repeatedError: 3, missingKnowledge: 3, retryWindowMs: 3 * 60_000, skillProven: 3 }

/**
 * @param {object} mem  createMemory's object
 * @param {object} [o]
 * @param {number} [o.days]     how far back to look
 * @param {string|null} [o.project]
 * @returns {Array<{ type: string, problem: string, evidence: string[], change: string, effect: string, risk: string, check: string, rollback: string }>}
 */
export function analyze(mem, { days = 7, project = null, thresholds = THRESHOLDS } = {}) {
  const now = mem.now()
  const since = new Date(now.getTime() - days * DAY).toISOString()
  const out = []

  // Errors that keep coming back.
  for (const r of mem.episodes.repeats({ project, kind: 'error', since, min: thresholds.repeatedError })) {
    const lesson = mem.lessons.bySignature(r.signature, { project: r.project })
    if (lesson?.fixStatus === 'verified') {
      if (lesson.fixedAt && r.last > lesson.fixedAt) {
        out.push({
          type: 'fix-did-not-hold',
          problem: `Ошибка «${r.signature}» повторяется после проверенного исправления (урок #${lesson.id}).`,
          evidence: [`${r.n} раз за ${days} дн., последний ${r.last}`, `исправление проверено ${lesson.fixedAt}`, `эпизод #${r.lastId}`],
          change: 'Пересмотреть причину урока: вернуть её в статус гипотезы и найти условие, при котором исправление не действует.',
          effect: 'Ошибка перестанет возвращаться или будет понятно, почему возвращается.',
          risk: 'Низкий: меняется только запись урока.',
          check: lesson.regressionTest ? `Запустить ${lesson.regressionTest}; повторений не должно быть 7 дней.` : 'Добавить регрессионный тест и убедиться, что он ловит ошибку.',
          rollback: 'Вернуть прежний статус урока через scripts/memory.mjs.',
        })
      }
      continue
    }
    out.push({
      type: 'repeated-error',
      problem: `Ошибка «${r.signature}» повторилась ${r.n} раз, проверенного решения нет.`,
      evidence: [`${r.n} раз с ${r.first} по ${r.last}`, `проект ${r.project}`, `эпизод #${r.lastId}`, lesson ? `урок #${lesson.id} (${lesson.fixStatus})` : 'урока нет'],
      change: lesson ? `Установить причину и проверить решение для урока #${lesson.id}.` : 'Завести урок: описать условия, найти причину.',
      effect: 'Меньше повторных сбоев; JARVIS сможет подсказать проверенное решение.',
      risk: 'Низкий: анализ и запись урока, без изменения кода.',
      check: 'После исправления ошибка не повторяется в эпизодах; есть тест на её повторение.',
      rollback: 'Удалить урок: scripts/memory.mjs lesson-delete <id>.',
    })
  }

  // Verified fixes with nothing guarding them.
  for (const l of mem.lessons.list({ project, limit: 200 })) {
    if (l.fixStatus === 'verified' && !l.regressionTest) {
      out.push({
        type: 'no-regression-test',
        problem: `У проверенного исправления урока #${l.id} нет регрессионного теста.`,
        evidence: [`урок #${l.id}, повторений ${l.occurrences}`, `исправлено ${l.fixedAt}`],
        change: 'Написать тест, который воспроизводит условия ошибки, и указать его в уроке.',
        effect: 'Возврат ошибки будет пойман тестом до выпуска.',
        risk: 'Низкий: добавляется тест.',
        check: 'Тест падает на коде до исправления и проходит после.',
        rollback: 'Удалить тест.',
      })
    }
  }

  // The same question to the model, again and again: knowledge that is missing.
  for (const r of mem.episodes.repeats({ project, kind: 'request', since, min: thresholds.missingKnowledge })) {
    out.push({
      type: 'missing-knowledge',
      problem: `Вопрос «${r.signature}» уходил в модель ${r.n} раз.`,
      evidence: [`${r.n} раз с ${r.first} по ${r.last}`, `эпизод #${r.lastId}`],
      change: 'Если ответ постоянный — добавить его в базу знаний (kb add) и подтвердить.',
      effect: 'Мгновенный ответ без обращения к модели, меньше затрат.',
      risk: 'Устаревание: для меняющихся фактов отметить «изменчивое» или задать срок.',
      check: 'Тот же вопрос отвечается из базы (knowledge_hit в журнале).',
      rollback: 'kb delete <id>.',
    })
  }

  // Asked again within minutes: the first answer did not land.
  const recent = mem.episodes.recent({ project, kind: 'request', limit: 500 }).filter((e) => e.createdAt >= since).reverse()
  const retried = new Map()
  for (let i = 1; i < recent.length; i++) {
    const a = recent[i - 1]
    const b = recent[i]
    if (a.signature && a.signature === b.signature && a.project === b.project && Date.parse(b.createdAt) - Date.parse(a.createdAt) <= thresholds.retryWindowMs) {
      const k = `${b.project}|${b.signature}`
      const e = retried.get(k) ?? { n: 0, ids: [], signature: b.signature }
      e.n++
      e.ids.push(b.id)
      retried.set(k, e)
    }
  }
  for (const e of retried.values()) {
    out.push({
      type: 'repeated-request',
      problem: `Запрос «${e.signature}» повторяли сразу после ответа (${e.n} раз).`,
      evidence: e.ids.slice(-5).map((id) => `эпизод #${id}`),
      change: 'Проверить эти ответы: не дошли, были неверны или неполны; при подтверждённой причине — урок или знание.',
      effect: 'Меньше лишних обращений к модели.',
      risk: 'Низкий: только разбор.',
      check: 'Повторных запросов по этой теме нет неделю.',
      rollback: 'Не требуется.',
    })
  }

  // What may no longer be true.
  const stale = mem.kb.stale({ project })
  if (stale.length) {
    out.push({
      type: 'stale-knowledge',
      problem: `${stale.length} записей базы знаний могли устареть.`,
      evidence: stale.slice(0, 10).map((r) => `#${r.id} (${r.why})`),
      change: 'Разобрать: подтвердить, поправить или вывести из употребления (memory.mjs retire <id>).',
      effect: 'В ответы не попадёт устаревшее.',
      risk: 'Низкий: выведенная запись сохраняется, не удаляется.',
      check: 'memory.mjs stale пуст для этих записей.',
      rollback: 'Вернуть запись: kb edit <id>.',
    })
  }

  // Skills: proven hypotheses and failing procedures.
  for (const s of mem.skills.list({ project, limit: 200 })) {
    if (s.status === 'hypothesis' && s.successes >= thresholds.skillProven && s.failures === 0) {
      out.push({
        type: 'skill-to-verify',
        problem: `Процедура #${s.id} «${s.name}» сработала ${s.successes} раз и ни разу не подвела, но остаётся гипотезой.`,
        evidence: [`использований ${s.uses}, успехов ${s.successes}`],
        change: 'Проверить шаги и подтвердить процедуру (memory.mjs skill-verify <id>).',
        effect: 'Её можно будет предлагать как проверенную.',
        risk: s.changesWorld ? 'Процедура меняет систему — подтверждать только после ручной проверки каждого шага.' : 'Низкий.',
        check: 'Повторное применение даёт ожидаемый результат.',
        rollback: 'memory.mjs skill-retire <id>.',
      })
    }
    if (s.status !== 'retired' && s.failures > s.successes && s.uses >= 2) {
      out.push({
        type: 'skill-failing',
        problem: `Процедура #${s.id} «${s.name}» подводит чаще, чем срабатывает.`,
        evidence: [`успехов ${s.successes}, неудач ${s.failures}`],
        change: 'Вывести из употребления или исправить шаги.',
        effect: 'JARVIS перестанет предлагать неработающую процедуру.',
        risk: 'Низкий.',
        check: 'Процедура не появляется в recall.',
        rollback: 'Создать процедуру заново.',
      })
    }
  }
  return out
}
