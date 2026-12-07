/**
 * The memory by hand: tasks, episodes, skills, lessons, recall, analysis.
 *
 * Same rule as knowledgeAdmin.mjs: NOTHING BECOMES VERIFIED, AND NOTHING IS
 * DELETED OR RETIRED, EXCEPT FROM AN INTERACTIVE TERMINAL. Reading works
 * anywhere. Recording progress (a task's steps, an error) works anywhere too,
 * because it vouches for nothing — a lesson recorded from a script has no
 * cause and no fix until a person gives them.
 *
 * The schema changes ONLY through `migrate` — opening the base never does
 * it (knowledge.mjs). `migrate` and `restore` need a person at a terminal
 * and ask whether the bridge is stopped. `migrate-check` migrates a COPY of
 * the file it is given, twice (the second must do nothing), and reports; the
 * original is only read. For these three the CLI does not open the default
 * database itself, so it holds no connection to the file being changed.
 */
/** Commands that work without the default database open. */
export const NO_DEFAULT_DB = new Set(['migrate-check', 'migrate', 'restore', 'backup', 'help', '--help', '-h'])
import { parseArgs } from 'node:util'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB, KnowledgeError, PROJECTS, SCHEMA_VERSION, backupKnowledge, knowledgeDir, migrateKnowledge, restoreKnowledge } from './knowledge.mjs'
import { createMemory } from './memory.mjs'
import { createVoiceAliases } from './voiceAlias.mjs'
import { formatRecall, recall } from './recall.mjs'
import { analyze } from './memoryReview.mjs'

const NEEDS_PERSON = new Set(['migrate', 'restore', 'skill-verify', 'lesson-cause', 'lesson-fix', 'retire', 'lesson-delete', 'skill-retire', 'episode-delete', 'alias-confirm', 'alias-reject', 'alias-delete', 'alias-edit', 'prune'])

const HELP = `Память JARVIS (задачи, эпизоды, процедуры, уроки)

Чтение (работает везде):
  status                                   схема, сколько чего
  tasks [--all] [--project P]              открытые (или все) задачи
  task <id>                                задача и её история
  episodes [--task N] [--project P]        последние эпизоды
  similar <слова> [--project P]            похожие прошлые эпизоды
  skills | lessons [--project P]           процедуры | уроки
  recall <вопрос> [--project P]            что будет передано модели на этот вопрос
  analyze [--days N] [--project P]         предложения по улучшению (ничего не меняет)
  stale [--project P]                      записи базы знаний, которые могли устареть
  migrate-check <knowledge.db>             проверить миграцию на КОПИИ файла (дважды)

Ход работы (работает везде, ничего не подтверждает):
  task-start <цель> [--project P]          task-step <id> <шаг>     task-next <id> <следующий шаг>
  task-pause <id>   task-resume <id>       task-fail <id> <ошибка>  task-done <id> [итог]   task-clear <id>
  lesson-add <описание ошибки> [--project P]

Голосовые соответствия (чему JARVIS научили: услышанная фраза → команда страницы; работает везде, ничего не меняет):
  aliases [--status candidate|confirmed|rejected]   список
  alias <id>                               запись целиком

Подтверждение и удаление (только в интерактивном терминале):
  alias-confirm <id>   alias-reject <id>   alias-delete <id>
  alias-edit <id> [--intent И] [--params '{"project":"yug-transfer"}']   сменить значение (проверяется заново)
  lesson-cause <id>   lesson-fix <id>   skill-verify <id>   skill-retire <id>
  retire <id записи базы знаний>   lesson-delete <id>   episode-delete <id>   prune [--days N]

Схема базы (только в интерактивном терминале, мост должен быть остановлен):
  migrate [--dir D]                        схема 1 → 2: проверка, резервная копия, миграция
  restore <файл.bak> [--dir D]             вернуть резервную копию (текущий файл переименовывается, не удаляется)

Резервная копия (работает везде, мост можно не останавливать, исходный файл не меняется):
  backup <новый-файл> [--dir D]            согласованная копия вместе с данными из -wal, проверенная

Проекты: ${PROJECTS.join(', ')}. По умолчанию jarvis.
`

const NOT_A_PERSON =
  'Эта команда подтверждает, выводит из употребления или удаляет память, поэтому работает только в интерактивном терминале, где отвечает человек. ' +
  'Выполните её сами: node scripts/memory.mjs <команда>'

const yes = (a) => /^(?:y|yes|д|да)$/i.test(String(a).trim())
const clip = (s, n = 80) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s))

const showTask = (t) =>
  [
    `#${t.id} [${t.status}] ${t.project}  ${t.goal}`,
    t.stage && `  этап: ${t.stage}`,
    t.done.length && `  сделано: ${t.done.map((x) => clip(x, 60)).join(' · ')}`,
    t.pending.length && `  осталось: ${t.pending.map((x) => clip(x, 60)).join(' · ')}`,
    t.constraints.length && `  ограничения: ${t.constraints.join(' · ')}`,
    t.next && `  следующий шаг: ${t.next}`,
    t.lastError && `  ошибка: ${t.lastError}`,
    t.result && `  итог: ${t.result}`,
    `  создано ${t.createdAt}, изменено ${t.updatedAt}${t.closedAt ? `, закрыто ${t.closedAt}` : ''}`,
  ].filter(Boolean).join('\n')
const showAlias = (a) =>
  `#${a.id} [${a.status}] «${clip(a.heard, 60)}» → ${a.intent} ${JSON.stringify(a.params)}${a.corrected ? `  (исправлено: «${clip(a.corrected, 60)}»)` : ''}${a.relatedId ? `  спорит с #${a.relatedId}` : ''}  использовано ${a.uses}`
const showEpisode = (e) => `#${e.id} ${e.createdAt} ${e.project} ${e.kind}${e.taskId ? ` task#${e.taskId}` : ''}${e.outcome ? ` [${e.outcome}]` : ''}  ${clip(e.summary)}`
const showSkill = (s) => `#${s.id} [${s.status}] ${s.project} ${s.name}${s.changesWorld ? ' (меняет систему)' : ''}  — ${clip(s.appliesWhen, 60)}  (${s.successes}/${s.uses})`
const showLesson = (l) =>
  `#${l.id} ${l.project} ×${l.occurrences} ${clip(l.problem, 60)}  причина: ${l.causeStatus}${l.cause ? ` «${clip(l.cause, 40)}»` : ''}  решение: ${l.fixStatus}${l.regressionTest ? `  тест: ${l.regressionTest}` : ''}`

/**
 * @param {string[]} argv
 * @param {{ mem: object | null, kb?: object | null, io: { tty: boolean, ask: (q: string) => Promise<string>, out: (s: string) => void, err: (s: string) => void } }} env
 *   mem is null when the base is schema 1 (createMemory refuses it); kb is the base itself.
 * @returns {Promise<number>}
 */
export async function runMemory(argv, { mem, kb = mem?.kb ?? null, io }) {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    io.out(HELP)
    return cmd ? 0 : 1
  }
  if (NEEDS_PERSON.has(cmd) && !io.tty) {
    io.err(NOT_A_PERSON)
    return 3
  }
  let args
  try {
    args = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { project: { type: 'string' }, all: { type: 'boolean' }, task: { type: 'string' }, limit: { type: 'string' }, days: { type: 'string' }, dir: { type: 'string' }, status: { type: 'string' }, intent: { type: 'string' }, params: { type: 'string' } },
    })
  } catch (err) {
    io.err(`Не понял аргументы: ${err.message}`)
    return 2
  }
  const { values, positionals } = args
  if (values.project && !PROJECTS.includes(values.project)) {
    io.err(`Проект должен быть один из: ${PROJECTS.join(', ')}`)
    return 2
  }
  const project = values.project ?? null
  const id = () => {
    const n = Number(positionals[0])
    if (!Number.isInteger(n) || n <= 0) {
      io.err(`Нужен номер: node scripts/memory.mjs ${cmd} <id>`)
      return null
    }
    return n
  }
  const words = (from = 0) => positionals.slice(from).join(' ').trim()
  const ask = async (q, fallback = '') => (await io.ask(q)).trim() || fallback
  // Everything but the schema commands and status works on the memory, which a schema-1 base does not have.
  if (!mem && !NO_DEFAULT_DB.has(cmd) && cmd !== 'status') {
    io.err(kb?.needsMigration
      ? 'База знаний в схеме 1: память (задачи, эпизоды, процедуры, уроки) появится после явной миграции. Остановите мост и выполните: node scripts/memory.mjs migrate'
      : 'База знаний не открыта.')
    return 4
  }

  try {
    switch (cmd) {
      case 'status': {
        if (!kb) return io.err('База знаний не открыта.'), 1
        const db = kb[DB]
        const s = kb.stats()
        io.out(`схема ${db.prepare('PRAGMA user_version').get().user_version} (эта версия знает ${SCHEMA_VERSION})${kb.needsMigration ? ' — режим совместимости, нужна явная миграция: node scripts/memory.mjs migrate' : ''}`)
        io.out(`знания: всего ${s.total}, подтверждённых ${s.verified}, кандидатов ${s.unverified}, заменённых ${s.superseded}, выведенных ${s.retired}`)
        if (!kb.needsMigration) {
          const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n
          io.out(`задачи ${n('tasks')} · эпизоды ${n('episodes')} · процедуры ${n('skills')} · уроки ${n('lessons')}`)
        }
        return 0
      }
      case 'migrate': {
        const dir = values.dir ?? knowledgeDir()
        io.out(`Миграция ${join(dir, 'knowledge.db')} на схему ${SCHEMA_VERSION}. Перед ней будет сделана и проверена резервная копия.`)
        if (!yes(await ask('Мост JARVIS остановлен (systemctl stop jarvis-bridge)? да/нет: '))) return io.out('Не выполнено: сначала остановите мост.'), 1
        if (!yes(await ask('Выполнить миграцию? да/нет: '))) return io.out('Не выполнено.'), 1
        const r = migrateKnowledge({ dir })
        if (r.status === 'already') io.out(`Уже схема ${r.to}: ничего не изменено, резервная копия не понадобилась. Записей ${r.records}.`)
        else io.out(`Готово: схема ${r.from} → ${r.to}, записей ${r.records}, целостность и индекс проверены.\nРезервная копия схемы ${r.from}: ${r.backup}\nОткат: node scripts/memory.mjs restore "${r.backup}"`)
        return 0
      }
      case 'restore': {
        const backup = positionals[0]
        if (!backup) return io.err('Какой файл? node scripts/memory.mjs restore <файл.bak>'), 2
        const dir = values.dir ?? knowledgeDir()
        io.out(`Восстановление ${join(dir, 'knowledge.db')} из ${backup}. Текущий файл будет переименован в knowledge.db.replaced-<время>, не удалён.`)
        if (!yes(await ask('Мост JARVIS остановлен? да/нет: '))) return io.out('Не выполнено: сначала остановите мост.'), 1
        if (!yes(await ask('Восстановить? да/нет: '))) return io.out('Не выполнено.'), 1
        const r = restoreKnowledge({ dir, backup })
        io.out(`Восстановлено: схема ${r.version}, записей ${r.records}, целостность проверена.${r.replaced ? `\nПрежний файл сохранён как ${r.replaced}` : ''}`)
        return 0
      }
      case 'backup': {
        const to = positionals[0]
        if (!to) return io.err('Куда? node scripts/memory.mjs backup <новый-файл>'), 2
        const r = await backupKnowledge({ dir: values.dir ?? knowledgeDir(), to })
        io.out(`Копия готова: ${r.file}. Схема ${r.version}, знаний ${r.records}, эпизодов ${r.episodes ?? '—'}, целостность проверена.\nВосстановление (мост остановлен): node scripts/memory.mjs restore "${r.file}"`)
        return 0
      }
      case 'tasks': {
        const rows = mem.tasks.list({ project, open: !values.all, limit: Number(values.limit) || 20 })
        if (!rows.length) io.out(values.all ? 'Задач нет.' : 'Открытых задач нет.')
        for (const t of rows) io.out(showTask(t))
        return 0
      }
      case 'task': {
        const n = id()
        if (n === null) return 2
        const t = mem.tasks.get(n)
        if (!t) {
          io.err(`Задачи ${n} нет.`)
          return 1
        }
        io.out(showTask(t))
        for (const e of mem.episodes.forTask(n)) io.out(`  ${showEpisode(e)}`)
        return 0
      }
      case 'episodes': {
        const rows = values.task ? mem.episodes.forTask(Number(values.task)) : mem.episodes.recent({ project, limit: Number(values.limit) || 20 })
        if (!rows.length) io.out('Эпизодов нет.')
        for (const e of rows) io.out(showEpisode(e))
        return 0
      }
      case 'similar': {
        if (!words()) {
          io.err('Что искать? node scripts/memory.mjs similar <слова>')
          return 2
        }
        const rows = mem.episodes.similar(words(), { project: project ?? 'jarvis' })
        if (!rows.length) io.out('Похожего не найдено.')
        for (const e of rows) io.out(`${showEpisode(e)}  (${Math.round(e.score * 100)}%)`)
        return 0
      }
      case 'skills': {
        const rows = mem.skills.list({ project })
        if (!rows.length) io.out('Процедур нет.')
        for (const s of rows) io.out(showSkill(s))
        return 0
      }
      case 'lessons': {
        const rows = mem.lessons.list({ project })
        if (!rows.length) io.out('Уроков нет.')
        for (const l of rows) io.out(showLesson(l))
        return 0
      }
      case 'recall': {
        if (!words()) {
          io.err('Какой вопрос? node scripts/memory.mjs recall <вопрос>')
          return 2
        }
        const r = recall(mem, words(), project ? { project, now: mem.now } : { now: mem.now })
        io.out(`проект ${r.project} · ${r.ms} мс`)
        io.out(formatRecall(r) ?? 'Ничего не будет передано: подходящих записей нет.')
        return 0
      }
      case 'analyze': {
        const list = analyze(mem, { days: Number(values.days) || 7, project })
        if (!list.length) io.out('Предложений нет.')
        for (const p of list) {
          io.out(`\n[${p.type}] ${p.problem}`)
          io.out(`  доказательства: ${p.evidence.join('; ')}`)
          io.out(`  предложение: ${p.change}`)
          io.out(`  эффект: ${p.effect}\n  риск: ${p.risk}\n  проверка: ${p.check}\n  откат: ${p.rollback}`)
        }
        return 0
      }
      case 'stale': {
        const rows = mem.kb.stale({ project })
        if (!rows.length) io.out('Устаревших записей нет.')
        for (const r of rows) io.out(`#${r.id} [${r.why}] ${r.project} ${clip(r.question || r.answer)}`)
        return 0
      }
      case 'migrate-check': {
        const src = positionals[0]
        if (!src) {
          io.err('Какой файл? node scripts/memory.mjs migrate-check <knowledge.db>')
          return 2
        }
        const dir = mkdtempSync(join(tmpdir(), 'jarvis-migrate-'))
        // A consistent copy even of a live file: VACUUM INTO, read-only on the source.
        const from = new DatabaseSync(src, { readOnly: true })
        const before = from.prepare('PRAGMA user_version').get().user_version
        const count = from.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
        from.prepare('VACUUM INTO ?').run(join(dir, 'knowledge.db'))
        from.close()
        const first = migrateKnowledge({ dir })
        const second = migrateKnowledge({ dir })
        const db = new DatabaseSync(join(dir, 'knowledge.db'), { readOnly: true })
        const after = db.prepare('PRAGMA user_version').get().user_version
        const ok = db.prepare('PRAGMA integrity_check').get().integrity_check
        const kept = db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n
        const projects = db.prepare('SELECT project, COUNT(*) AS n FROM knowledge GROUP BY project').all()
        db.close()
        io.out(`копия: ${join(dir, 'knowledge.db')}`)
        io.out(`схема ${before} → ${after}; целостность ${ok}; индекс ok; записей ${count} → ${kept}`)
        io.out(`повторный запуск: ${second.status === 'already' ? 'ничего не изменил' : second.status}`)
        io.out(`по проектам: ${projects.map((p) => `${p.project} ${p.n}`).join(', ') || '—'}`)
        io.out(`резервная копия схемы ${before}: ${first.backup ?? 'не понадобилась'}`)
        return ok === 'ok' && kept === count && second.status === 'already' ? 0 : 1
      }

      case 'task-start': {
        if (!words()) {
          io.err('Какая цель? node scripts/memory.mjs task-start <цель>')
          return 2
        }
        io.out(showTask(mem.tasks.start({ project: project ?? 'jarvis', goal: words() })))
        return 0
      }
      case 'task-step':
      case 'task-next':
      case 'task-fail':
      case 'task-done': {
        const n = id()
        if (n === null) return 2
        const text = words(1)
        if (!text && cmd !== 'task-done') {
          io.err(`Нужен текст: node scripts/memory.mjs ${cmd} <id> <текст>`)
          return 2
        }
        const t =
          cmd === 'task-step' ? mem.tasks.step(n, { done: text })
            : cmd === 'task-next' ? mem.tasks.step(n, { next: text })
              : cmd === 'task-fail' ? mem.tasks.fail(n, text)
                : mem.tasks.finish(n, text)
        io.out(showTask(t))
        return 0
      }
      case 'task-pause':
      case 'task-resume':
      case 'task-clear': {
        const n = id()
        if (n === null) return 2
        const t = cmd === 'task-pause' ? mem.tasks.pause(n) : cmd === 'task-resume' ? mem.tasks.resume(n) : mem.tasks.clear(n)
        io.out(showTask(t))
        return 0
      }
      case 'lesson-add': {
        if (!words()) {
          io.err('Что за ошибка? node scripts/memory.mjs lesson-add <описание>')
          return 2
        }
        io.out(showLesson(mem.lessons.record({ project: project ?? 'jarvis', problem: words() })))
        return 0
      }

      case 'lesson-cause': {
        const n = id()
        if (n === null) return 2
        const l = mem.lessons.get(n)
        if (!l) return io.err(`Урока ${n} нет.`), 1
        io.out(showLesson(l))
        const cause = await ask('причина: ')
        if (!cause) return io.out('Отменено.'), 1
        const sure = yes(await ask('Причина УСТАНОВЛЕНА (проверена), а не предполагается? да/нет: '))
        io.out(showLesson(mem.lessons.setCause(n, cause, { provenance: sure ? 'user-confirmed' : 'extracted' })))
        return 0
      }
      case 'lesson-fix': {
        const n = id()
        if (n === null) return 2
        const l = mem.lessons.get(n)
        if (!l) return io.err(`Урока ${n} нет.`), 1
        io.out(showLesson(l))
        const fix = await ask('решение: ')
        if (!fix) return io.out('Отменено.'), 1
        const verification = await ask('как проверено, что оно работает (пусто — не проверено): ')
        const regressionTest = await ask('тест, который ловит повторение (необязательно): ')
        const sure = verification ? yes(await ask('Сохранить решение как ПРОВЕРЕННОЕ? да/нет: ')) : false
        io.out(showLesson(mem.lessons.setFix(n, fix, { provenance: sure ? 'user-confirmed' : 'extracted', verification: sure ? verification : '', regressionTest })))
        return 0
      }
      case 'skill-verify':
      case 'skill-retire': {
        const n = id()
        if (n === null) return 2
        const s = mem.skills.get(n)
        if (!s) return io.err(`Процедуры ${n} нет.`), 1
        io.out(`${showSkill(s)}\n  шаги: ${s.steps.map((x, i) => `${i + 1}) ${x}`).join(' ')}\n  ожидается: ${s.expected}\n  проверка: ${s.checks}`)
        const q = cmd === 'skill-verify' ? '\nВы проверили эти шаги и подтверждаете процедуру? да/нет: ' : '\nВывести процедуру из употребления? да/нет: '
        if (!yes(await ask(q))) return io.out('Ничего не изменено.'), 1
        io.out(showSkill(cmd === 'skill-verify' ? mem.skills.verify(n, { provenance: 'user-confirmed' }) : mem.skills.retire(n)))
        return 0
      }
      case 'retire': {
        const n = id()
        if (n === null) return 2
        const r = mem.kb.get(n)
        if (!r) return io.err(`Записи ${n} нет.`), 1
        io.out(`#${r.id} ${r.project} ${r.question ? `${r.question} → ` : ''}${r.answer}`)
        const reason = await ask('почему устарела: ')
        if (!yes(await ask('Вывести из употребления (запись сохранится, но не будет использоваться)? да/нет: '))) return io.out('Ничего не изменено.'), 1
        mem.kb.retire(n, reason)
        io.out(`Выведена: #${n}`)
        return 0
      }
      case 'lesson-delete':
      case 'episode-delete': {
        const n = id()
        if (n === null) return 2
        if (!yes(await ask(`Удалить ${cmd === 'lesson-delete' ? 'урок' : 'эпизод'} #${n} насовсем? да/нет: `))) return io.out('Не удалено.'), 1
        const gone = cmd === 'lesson-delete' ? mem.lessons.remove(n) : mem.episodes.remove(n)
        io.out(gone ? `Удалено: #${n}` : `Записи ${n} нет.`)
        return gone ? 0 : 1
      }
      case 'aliases':
      case 'alias': {
        const va = createVoiceAliases(mem.kb)
        const show = showAlias
        if (cmd === 'aliases') {
          const rows = va.list({ status: values.status ?? null })
          io.out(rows.length ? rows.map(show).join('\n') : 'Соответствий нет.')
          return 0
        }
        const n = id()
        if (n === null) return 2
        const a = va.get(n)
        io.out(show(a))
        io.out(`  создано ${a.createdAt}, изменено ${a.updatedAt}${a.confirmedAt ? `, подтверждено ${a.confirmedAt} (${a.confirmedVia})` : ''}`)
        return 0
      }
      case 'alias-confirm':
      case 'alias-reject':
      case 'alias-delete': {
        const n = id()
        if (n === null) return 2
        const va = createVoiceAliases(mem.kb)
        const a = va.get(n)
        io.out(`#${a.id} [${a.status}] «${a.heard}» → ${a.intent} ${JSON.stringify(a.params)}${a.relatedId ? `  (спорит с #${a.relatedId})` : ''}`)
        const q = { 'alias-confirm': 'Фраза будет значить это всегда (старое спорное значение, если оно есть, отклоняется). Подтвердить? да/нет: ', 'alias-reject': 'Отклонить (запись сохранится, но искаться не будет)? да/нет: ', 'alias-delete': 'Удалить насовсем? да/нет: ' }[cmd]
        if (!yes(await ask(q))) return io.out('Ничего не изменено.'), 1
        if (cmd === 'alias-confirm') va.confirm(n, null, { via: 'terminal' })
        else if (cmd === 'alias-reject') va.reject(n)
        else va.remove(n)
        io.out(`Готово: #${n}`)
        return 0
      }
      case 'alias-edit': {
        const n = id()
        if (n === null) return 2
        let params
        if (values.params !== undefined) {
          try {
            params = JSON.parse(values.params)
          } catch {
            return io.err('--params: нужен JSON, например \'{"project":"yug-transfer"}\''), 2
          }
        }
        if (values.intent === undefined && params === undefined) return io.err('Укажите --intent и/или --params.'), 2
        const va = createVoiceAliases(mem.kb)
        io.out(`было:  ${showAlias(va.get(n))}`)
        const next = va.edit(n, { intent: values.intent, params })
        io.out(`стало: ${showAlias(next)}`)
        return 0
      }
      case 'prune': {
        const days = Number(values.days) || 180
        if (!yes(await ask(`Удалить эпизоды старше ${days} дней? да/нет: `))) return io.out('Не удалено.'), 1
        const report = mem.episodes.prune({ days })
        io.out(`Удалено эпизодов: ${report.deleted}`)
        io.out(`Сохранено: без анализа ${report.kept.unanalysed}, со ссылками ${report.kept.referenced}, по анализу ${report.kept.analyzer}`)
        if (report.pending.length) io.out(`Ожидают анализа: ${report.pending.join(', ')}`)
        return 0
      }
      default:
        io.err(`Неизвестная команда «${cmd}».\n`)
        io.out(HELP)
        return 2
    }
  } catch (err) {
    io.err(err instanceof KnowledgeError ? `Не выполнено: ${err.message}` : `Ошибка: ${err.message}`)
    return 1
  }
}

export { createMemory }
