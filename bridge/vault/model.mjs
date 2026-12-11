/**
 * Stage 6: the Obsidian view of the knowledge base. PURE functions: rows in, notes out. No file or database access here.
 * The database stays the only source of truth; a vault is a generated, disposable, deterministic view (same rows → same bytes).
 * Anything that fails the memory privacy checks (secrets, personal data, injected instructions) is withheld, never written.
 */
import { createHash } from 'node:crypto'
import { inspect } from '../contentGuard.mjs'

export const LAYERS = Object.freeze(['RAW', 'WIKI', 'OUTPUT', 'SCHEMAS', 'ARCHIVE'])
export const PROJECT_IDS = Object.freeze(['jarvis', 'yug-transfer', 'shared', 'tech', 'helpers'])
export const GENERATED_MARK = '<!-- jarvis:generated -->'
const MAX_BODY = 8000
const MAX_EPISODE_LINES = 200

export const sha = (text) => createHash('sha256').update(text).digest('hex')
const clip = (value, n) => { const s = String(value ?? '').replace(/\r\n?/g, '\n').trim(); return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s }
const oneLine = (value, n) => clip(value, n).replace(/\s+/g, ' ')

/** A safe file-name part: letters, digits and dashes only; never a path piece. */
export function slug(text, max = 48) {
  const s = String(text ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/g, '')
  return s || 'zapis'
}
const projectOf = (p) => (PROJECT_IDS.includes(p) ? p : 'shared')

/** YAML scalar: JSON strings are valid YAML, so quoting is exact and injection-proof. */
const y = (v) => (v === null || v === undefined ? 'null' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(String(v)))
export function frontmatter(fields) {
  const lines = ['---']
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      lines.push(value.length ? `${key}:` : `${key}: []`)
      for (const item of value) lines.push(`  - ${y(item)}`)
    } else lines.push(`${key}: ${y(value)}`)
  }
  lines.push('---')
  return lines.join('\n')
}

const idOf = (table, id) => `jarvis:${table}:${id}`
const pathOf = (layer, project, table, id, title) => `${layer}/${projectOf(project)}/${table}/${id}-${slug(title)}.md`
const link = (path, label) => `[[${path.replace(/\.md$/, '')}|${oneLine(label, 60).replace(/[|\]\[]/g, ' ')}]]`

function safe(texts) {
  const reasons = new Set()
  for (const text of texts) if (typeof text === 'string' && text) for (const r of inspect(text).reasons) reasons.add(r)
  return [...reasons]
}

/**
 * rows: { knowledge, lessons, skills, episodes, tasks, docs: [{name, text}], rules: [{id, project, audience, priority, text}] }
 * Returns { notes: Map(path → { path, layer, project, id, text, hash }), withheld: [{id, reasons}], links: [[from, to]] }.
 */
export function buildVault(rows = {}) {
  const notes = new Map()
  const withheld = []
  const edges = []
  const byId = new Map() // jarvis id -> path
  const add = (note) => { notes.set(note.path, { ...note, hash: sha(note.text) }) }

  // pass 1: paths, so links can point anywhere regardless of order
  const knowledge = [...(rows.knowledge ?? [])].sort((a, b) => a.id - b.id)
  const lessons = [...(rows.lessons ?? [])].sort((a, b) => a.id - b.id)
  const skills = [...(rows.skills ?? [])].sort((a, b) => a.id - b.id)
  const kPath = (k) => pathOf(k.status === 'active' ? 'WIKI' : 'ARCHIVE', k.project, k.kind, k.id, k.question || k.topic || k.answer)
  const lPath = (l) => pathOf(l.retired ? 'ARCHIVE' : 'WIKI', l.project, 'lesson', l.id, l.problem)
  const sPath = (s) => pathOf(s.status === 'retired' ? 'ARCHIVE' : 'WIKI', s.project, 'skill', s.id, s.name)
  const ref = (id) => byId.get(id)
  const projectOfId = new Map()
  const entries = []

  // Phase 1 collects every record and decides, per record, whether it may be written at all: EVERY emitted string is inspected
  // (title, body, and each header field), and a project outside the five known ones is withheld, never folded into «shared».
  const emit = (entry) => {
    const { id, project, fields, title, body } = entry
    const reasons = safe([title, body, ...Object.values(fields).filter((v) => typeof v === 'string')])
    if (!PROJECT_IDS.includes(project)) reasons.push('unknown-project')
    if (reasons.length) { withheld.push({ id, reasons }); return }
    byId.set(id, entry.path)
    projectOfId.set(id, project)
    entries.push(entry)
  }
  // Phase 2 (below) renders the allowed records. A link is written only to a note that is itself written AND is in the same project:
  // a link must not reveal a withheld record (its id or title-derived path) nor the existence of another project's record.
  const render = ({ id, path, layer, project, fields, title, body, related }) => {
    const links = related.filter((r) => ref(r.id) && projectOfId.get(r.id) === project).map((r) => ({ ...r, path: ref(r.id) }))
    for (const l of links) edges.push([id, l.id])
    const text = [
      frontmatter({ id, ...fields, project: projectOf(project), content_hash: sha(clip(body, MAX_BODY)), links: links.map((l) => l.id) }),
      '', `# ${oneLine(title, 160)}`, '', clip(body, MAX_BODY), '',
      links.length ? `## Связи\n${links.map((l) => `- ${l.type}: ${link(l.path, l.id)}`).join('\n')}\n` : '',
      GENERATED_MARK, '',
    ].join('\n')
    const { table, status, confidence } = fields
    add({ path, layer, project: projectOf(project), id, text, table, status, confidence })
  }

  for (const k of knowledge) {
    const related = []
    if (k.related_id) related.push({ type: k.status === 'active' ? 'связано' : 'заменено записью', id: idOf('knowledge', k.related_id) })
    emit({ id: idOf('knowledge', k.id), path: kPath(k), layer: k.status === 'active' ? 'WIKI' : 'ARCHIVE', project: k.project,
      title: k.question || k.topic || `Запись ${k.id}`, body: k.answer, related,
      fields: { table: 'knowledge', kind: k.kind, status: k.status, confidence: k.confidence, provenance: k.provenance, source: k.source ?? '', evidence: oneLine(k.evidence, 300), task_ref: k.task_ref ?? '', created: k.created_at, updated: k.updated_at, confirmed: k.confirmed_at ?? null, version: k.updated_at } })
  }
  for (const l of lessons) {
    const related = l.skill_id ? [{ type: 'навык', id: idOf('skill', l.skill_id) }] : []
    const body = [`**Проблема:** ${l.problem}`, l.conditions && `**Условия:** ${l.conditions}`, l.cause && `**Причина (${l.cause_status}):** ${l.cause}`, l.fix && `**Исправление (${l.fix_status}):** ${l.fix}`, l.verification && `**Проверка:** ${l.verification}`].filter(Boolean).join('\n\n')
    emit({ id: idOf('lesson', l.id), path: lPath(l), layer: l.retired ? 'ARCHIVE' : 'WIKI', project: l.project, title: l.problem, body, related,
      fields: { table: 'lessons', kind: 'lesson', status: l.retired ? 'retired' : 'active', cause_status: l.cause_status, fix_status: l.fix_status, signature: l.signature, occurrences: l.occurrences, provenance: l.provenance, source: l.source ?? '', evidence: oneLine(l.evidence, 300), task_ref: l.task_ref ?? '', created: l.first_seen, updated: l.updated_at, version: l.updated_at } })
  }
  for (const s of skills) {
    const related = s.lesson_id ? [{ type: 'урок', id: idOf('lesson', s.lesson_id) }] : []
    const body = [`**Когда применять:** ${s.applies_when}`, `**Шаги:**\n${s.steps}`, s.expected && `**Ожидаемо:** ${s.expected}`, s.limits && `**Ограничения:** ${s.limits}`, s.checks && `**Проверки:** ${s.checks}`].filter(Boolean).join('\n\n')
    emit({ id: idOf('skill', s.id), path: sPath(s), layer: s.status === 'retired' ? 'ARCHIVE' : 'WIKI', project: s.project, title: s.name, body, related,
      fields: { table: 'skills', kind: 'skill', status: s.status, changes_world: Boolean(s.changes_world), uses: s.uses, successes: s.successes, failures: s.failures, provenance: s.provenance, source: s.source ?? '', evidence: oneLine(s.evidence, 300), task_ref: s.task_ref ?? '', created: s.created_at, updated: s.updated_at, version: s.updated_at } })
  }

  for (const entry of entries) render(entry)

  // RAW: episodes as one note per project and day (not one per row)
  const days = new Map()
  for (const e of [...(rows.episodes ?? [])].sort((a, b) => a.id - b.id)) {
    const day = String(e.created_at ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    if (!PROJECT_IDS.includes(e.project)) { withheld.push({ id: idOf('episode', e.id), reasons: ['unknown-project'] }); continue }
    const key = `${e.project}/${day}`
    const line = `- #${e.id} [${e.kind}]${e.outcome ? ` (${e.outcome})` : ''} ${oneLine(e.summary, 200)}${e.task_id ? ` · задача ${e.task_id}` : ''}${e.signature ? ` · ${oneLine(e.signature, 60)}` : ''}`
    const reasons = safe([line])
    if (reasons.length) { withheld.push({ id: idOf('episode', e.id), reasons }); continue }
    if (!days.has(key)) days.set(key, [])
    days.get(key).push(line)
  }
  for (const [key, lines] of [...days].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [project, day] = key.split('/')
    const shown = lines.slice(0, MAX_EPISODE_LINES)
    const text = [frontmatter({ id: `jarvis:episodes:${project}:${day}`, table: 'episodes', kind: 'episode-day', status: 'active', project, date: day, count: lines.length, content_hash: sha(shown.join('\n')), links: [] }), '', `# Эпизоды ${day} (${project})`, '', ...shown, lines.length > shown.length ? `\n_Показано ${shown.length} из ${lines.length}._` : '', '', GENERATED_MARK, ''].join('\n')
    add({ path: `RAW/${project}/episodes/${day}.md`, layer: 'RAW', project, id: `jarvis:episodes:${project}:${day}`, text })
  }

  // OUTPUT: documents of the work (reports); names and text are inspected
  for (const d of [...(rows.docs ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!/^[A-Za-z0-9][\w.-]{0,100}\.md$/.test(d.name ?? '') || typeof d.text !== 'string') continue
    const nameReasons = safe([d.name])
    const reasons = [...new Set([...nameReasons, ...safe([d.text])])]
    if (reasons.length) { withheld.push({ id: nameReasons.length ? 'document' : `document:${d.name}`, reasons }); continue }
    const body = clip(d.text, 20000)
    const text = [frontmatter({ id: `jarvis:document:${d.name}`, table: 'docs', kind: 'document', status: 'active', project: 'shared', content_hash: sha(body), links: [] }), '', body, '', GENERATED_MARK, ''].join('\n')
    add({ path: `OUTPUT/${d.name}`, layer: 'OUTPUT', project: 'shared', id: `jarvis:document:${d.name}`, text })
  }

  // SCHEMAS: the structure, and the mandatory rules the owner already sees (text only, never hashes)
  const schema = (name, title, body) => add({ path: `SCHEMAS/${name}.md`, layer: 'SCHEMAS', project: 'shared', id: `jarvis:schema:${name}`,
    text: [frontmatter({ id: `jarvis:schema:${name}`, table: 'schema', kind: 'schema', status: 'active', project: 'shared', content_hash: sha(body), links: [] }), '', `# ${title}`, '', body, '', GENERATED_MARK, ''].join('\n') })
  schema('layers', 'Слои хранилища', 'RAW — исходные материалы (эпизоды по дням). WIKI — знания, уроки, навыки по проектам. OUTPUT — результаты работы (отчёты). SCHEMAS — структура и правила. ARCHIVE — архив: заменённые и снятые записи.\n\nБаза знаний JARVIS — единственный источник. Это хранилище создаётся из базы и может быть удалено и создано заново. Правки заметок превращаются в **кандидатов** и применяются только после подтверждения.')
  schema('note-format', 'Формат заметки', 'YAML-заголовок: id (jarvis:<таблица>:<номер>), table, kind, status, project, version, content_hash, links. Тело — текст записи. Ниже метки `' + GENERATED_MARK + '` ничего не добавляйте. Поля id, project, status и confidence менять нельзя — такие правки игнорируются.')
  schema('vocabulary', 'Словари', `Проекты: ${PROJECT_IDS.join(', ')}.\nВиды знаний: fact, preference, qa, self, note, rule, decision, constraint.\nСтатусы знаний: active, superseded, retired. Навыки: hypothesis, verified, retired.`)
  const rules = [...(rows.rules ?? [])].filter((r) => (r.status === undefined || r.status === 'active') && Number.isInteger(r.id) && Number.isInteger(r.priority)).sort((a, b) => a.id - b.id)
  const ruleText = rules.filter((r) => safe([r.text, r.audience]).length === 0 && PROJECT_IDS.includes(r.project)).map((r) => `- №${r.id} [${projectOf(r.project)} · ${r.audience} · приоритет ${r.priority}] ${oneLine(r.text, 400)}`).join('\n')
  if (ruleText) schema('mandatory-rules', 'Обязательные правила (справка)', `${ruleText}\n\nСправка для чтения: изменить правило можно только через подписанный выпуск правил.`)

  return { notes, withheld, links: edges }
}
