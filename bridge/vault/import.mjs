/** Turns edits into proposals through the injected memory submitter. */
import { lstatSync, opendirSync } from 'node:fs'
import { inspect } from '../contentGuard.mjs'
import { fixMode, inside, lockVault, MANIFEST_DIR, MAX_VAULT_FILES, readManifest, readMarkdown, recordReceipt, vaultRoot, wasImported, writeManifest } from './export.mjs'
import { GENERATED_MARK, PROJECT_IDS, sha } from './model.mjs'

const protectedFields = ['id', 'project', 'status', 'confidence', 'table']
const tables = new Map([['knowledge', 'knowledge'], ['lesson', 'lessons'], ['skill', 'skills']])
const kinds = ['fact', 'preference', 'qa', 'self', 'note', 'rule', 'decision', 'constraint']
const invalid = () => new Error('invalid note format')

const scalarFields = new Set(('id project status confidence table kind provenance source evidence task_ref created updated ' +
  'confirmed version cause_status fix_status signature occurrences changes_world uses successes failures date count content_hash').split(' '))

function parseScalar(key, value) {
  if (key === 'links' && value === '[]') return []
  if (value.startsWith('"')) {
    const parsed = JSON.parse(value)
    if (typeof parsed !== 'string') throw invalid()
    return parsed
  }
  if (!scalarFields.has(key) || /^[-?:](?:\s|$)|^[&*!|>@`#%'"\[\]{}]|:\s|\s#|:$/.test(value)) throw invalid()
  if (/^(?:null|~)$/i.test(value)) return null
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true'
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
    const number = Number(value)
    if (!Number.isFinite(number)) throw invalid()
    return number
  }
  return value
}

function parseNote(text, requireHeader) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const fields = Object.create(null)
  let start = 0
  if (lines[0] === '---') {
    const end = lines.indexOf('---', 1)
    if (end < 0) throw invalid()
    for (let i = 1; i < end; i++) {
      const match = /^([a-z][a-z0-9_]*):(?: (\S[^\r\n]*))?$/.exec(lines[i])
      if (!match || Object.hasOwn(fields, match[1])) throw invalid()
      const [, key, raw] = match
      const value = raw?.trimEnd()
      if (value === undefined) {
        if (key !== 'links') throw invalid()
        const list = []
        while (i + 1 < end && lines[i + 1].startsWith('  - ')) {
          const item = JSON.parse(lines[++i].slice(4))
          if (typeof item !== 'string' || lines[i] !== '  - ' + JSON.stringify(item)) throw invalid()
          list.push(item)
        }
        if (!list.length) throw invalid()
        fields[key] = list
      } else fields[key] = parseScalar(key, value)
    }
    start = end + 1
  } else if (requireHeader) throw invalid()

  const stop = lines.indexOf(GENERATED_MARK, start)
  const content = lines.slice(start, stop < 0 ? undefined : stop)
  const heading = content.findIndex((line) => /^# \S/.test(line))
  if (content.slice(0, heading).some((line) => /^(?:---|\.\.\.)(?:\s|$)|^%/.test(line))) throw invalid()
  const title = content[heading]?.slice(2).trim()
  const bodyLines = content.slice(heading + 1)
  const markerMissing = requireHeader && stop < 0
  const generatedLink = /^- (?:связано|заменено записью|навык|урок): \[\[[^|\]]+\|jarvis:[a-z]+:[\w:.-]+\]\]$/
  if (markerMissing) {
    const links = bodyLines.findIndex((line, i) => line === '## Связи' && generatedLink.test(bodyLines[i + 1]))
    if (links >= 0) bodyLines.length = links
  }
  if (stop >= 0 || markerMissing) {
    const links = bodyLines.lastIndexOf('## Связи')
    const block = bodyLines.slice(links + 1).join('\n').trim()
    if (links >= 0 && block && block.split('\n').every((line) => generatedLink.test(line) ||
        markerMissing && /^(?:- )?\[\[[^\]\n]+\]\]$/.test(line.trim()))) bodyLines.length = links
  }
  const body = bodyLines.join('\n').trim()
  if (!title || !body) throw invalid()
  return { fields, title, body, markerMissing }
}

/** Scan Markdown hashes without retaining note bodies. */
export function scanVault(root) {
  return scanRoot(vaultRoot(root))
}

function scanRoot(root, modes) {
  if (!lstatSync(root, { throwIfNoEntry: false })) return null
  const manifest = readManifest(root)
  const disk = new Map()
  const tooBig = []
  let visited = 0
  let truncated = false
  function walk(dir, prefix) {
    if (modes) fixMode(dir, 0o700, modes)
    const entries = opendirSync(dir)
    try {
      for (let entry; (entry = entries.readSync());) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
        const path = prefix + entry.name
        const full = inside(root, path)
        const stat = lstatSync(full, { throwIfNoEntry: false })
        if (stat?.isDirectory()) walk(full, path + '/')
        else if (stat?.isFile()) {
          if (visited++ >= MAX_VAULT_FILES) { truncated = true; break }
          if (!path.endsWith('.md')) continue
          const file = readMarkdown(full)
          if (!file) continue
          disk.set(path, file)
          if (file.tooBig) tooBig.push(path)
          else if (modes && (file.hash === manifest.files[path]?.hash || wasImported(manifest, path, file.hash))) {
            fixMode(full, 0o600, modes)
          }
        }
        if (truncated) break
      }
    } finally { entries.closeSync() }
  }
  walk(root, '')
  return { manifest, disk, tooBig, truncated }
}

export async function importVault({ root, submit, dryRun = false } = {}) {
  const report = { absent: false, submitted: [], pending: [], rejected: [], withheld: [], failed: [], ignoredFields: 0,
    manifestIssues: [], markerMissing: [], tooBig: [], truncated: false, modesFixed: 0, hardlinked: 0 }
  root = vaultRoot(root)
  if (!lstatSync(root, { throwIfNoEntry: false })) return { ...report, absent: true }
  const unlock = dryRun ? undefined : lockVault(root, report)
  try {
    return await importRoot(root, submit, dryRun, report)
  } finally { unlock?.() }
}

async function importRoot(root, submit, dryRun, report) {
  const { manifest, disk, tooBig, truncated } = scanRoot(root, dryRun ? undefined : report)
  Object.assign(report, { manifestIssues: manifest.manifestIssues, tooBig, truncated })
  if (!dryRun) fixMode(inside(root, MANIFEST_DIR + '/manifest.json'), 0o600, report)
  const missingProjects = new Map()
  for (const [path, entry] of Object.entries(manifest.files)) {
    if (entry.id && !disk.has(path)) missingProjects.set(entry.id, entry.project ?? path.split('/')[1])
  }
  for (const [path, file] of disk) {
    const known = manifest.files[path]
    const [layer, folder, ...rest] = path.split('/')
    const local = !known || known.local
    if (!file.hash || wasImported(manifest, path, file.hash) || (known && !known.edited && file.hash === known.hash)) continue
    if (!known && layer !== 'WIKI') continue

    const id = known?.id
    const table = tables.get(id?.split(':')[1])
    if (!local && !table) continue // Generated reference layers have no editable candidate type.
    const project = local ? folder : known.project ?? folder
    if (!rest.length || !PROJECT_IDS.includes(project) || folder !== project ||
        (layer !== 'WIKI' && (local || layer !== 'ARCHIVE'))) {
      report.rejected.push(path)
      continue
    }

    const current = readMarkdown(inside(root, path), true)
    if (current?.tooBig) { report.tooBig.push(path); continue }
    if (!current) continue
    const { hash, text } = current
    if (wasImported(manifest, path, hash) || (known && !known.edited && hash === known.hash)) continue

    let note
    try { note = parseNote(text, !local) } catch {
      report.rejected.push(path)
      continue
    }
    const { fields, title, body, markerMissing } = note
    if (markerMissing) report.markerMissing.push(path)
    const origin = missingProjects.get(fields.id)
    if ((local && Object.hasOwn(fields, 'id')) || (origin && origin !== project)) {
      report.rejected.push(path)
      continue
    }

    const baseline = local ? { project } : {
      id, project, table,
      status: known.status ?? (table !== 'skills' && layer === 'WIKI' ? 'active' : undefined),
      confidence: known.confidence,
    }
    for (const field of protectedFields) {
      // Version 1 entries may lack the original status and confidence.
      if (!local && field === 'confidence' && table === 'knowledge' && !Object.hasOwn(known, 'table')) continue
      if (!local && field === 'status' && baseline.status === undefined) continue
      if (local && field === 'project' && !Object.hasOwn(fields, 'project')) continue
      if (fields[field] !== baseline[field]) report.ignoredFields++
    }
    const type = local ? 'note' : table === 'knowledge' ? fields.kind : id.split(':')[1]
    if (table === 'knowledge' && !kinds.includes(type)) { report.rejected.push(path); continue }
    const evidence = `obsidian:${path}@${hash}`
    const reasons = [...new Set([title, body, evidence].flatMap((value) => inspect(value).reasons))]
    if (reasons.length) { report.withheld.push({ path, reasons }); continue }
    if (dryRun) { report.pending.push(path); continue }

    const input = { project, type, question: title, text: body, evidence, key: sha(path + hash) }
    if (id) input.related = id
    try {
      const result = await submit(input)
      if (result === false || result?.ok === false) { report.failed.push(path); continue }
    } catch {
      report.failed.push(path)
      continue
    }
    const latest = readManifest(root)
    const entry = latest.files[path] ?? known ?? { local: true, project, hash }
    latest.files[path] = markerMissing ? { ...entry, edited: true } : entry
    recordReceipt(latest, path, hash)
    manifest.receipts = latest.receipts
    report.manifestIssues = [...new Set([...report.manifestIssues, ...latest.manifestIssues])]
    writeManifest(root, { version: 1, ...latest }, report)
    report.submitted.push(path)
  }
  return report
}
