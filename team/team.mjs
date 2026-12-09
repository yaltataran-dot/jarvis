#!/usr/bin/env node
/**
 * jarvis-team — how Claude, the lead developer, hands work to the helpers (Codex CLI, Antigravity CLI) through the JARVIS agents hub,
 * and takes the results back. Root only (it writes into the hub's data and reads the results there).
 *
 *   jarvis-team status
 *   jarvis-team run   [--kind code|fix|test|review|research|diagnose|analyze|docs|text] [--out FILE] [--root DIR] [--prefer codex|antigravity] [--only a,b]
 *                     [--read-only] [--verify "cmd"] (--task "…" | --task-file F) [--no-wait] [--wait-min N] FILE…
 *   jarvis-team wait  ID [--wait-min N]      jarvis-team show ID [--lines N]      jarvis-team diff ID [FILE]
 *   jarvis-team apply ID [FILE…]             jarvis-team cancel ID                jarvis-team list
 *   jarvis-team accept ID --evidence "how Claude checked it" [--failed] [--used lesson#12,skill#2]   (after apply + Claude's own check;
 *                         --used = the records Claude saw applied; default: what the helper lists as used)
 *   jarvis-team experience ID                 the structured report of an accepted task
 *
 * Shared memory (teamMemory.mjs): `run` adds 1–3 confirmed records for the task (--project, default tech;
 * --no-memory to skip) with the helper's rights, as data; `accept` turns the helper's experience block into
 * candidates authored by the helper and logs how the offered experience did. Nothing is confirmed here.
 *
 * Only the files named go to the helper (a copy, in the task's own folder); the original tree is never touched by a helper.
 * `apply` writes a result back only where the original is still what was given, or merges it three-way when it changed
 * meanwhile; a conflict is written nowhere and reported. Exit codes: 0 done · 2 failed · 3 no helper available (Claude does
 * it himself) · 4 still running.
 */
import { request } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { acceptReport, contextPack, logOffered, packText } from './teamMemory.mjs'

const SOCKET = process.env.HUB_SOCKET || './run/hub.sock'
// Prefer the registered client key while older installations still use a shared token.
const CLIENT = process.env.JARVIS_HUB_CLIENT || 'claude'
const CLIENT_KEY = (() => { try { return readFileSync(process.env.JARVIS_HUB_KEY, 'utf8').trim() } catch { return '' } })()
const CALLER_TOKEN = CLIENT_KEY ? '' : (() => { try { return readFileSync(process.env.JARVIS_HUB_CALLER_TOKEN || './config/hub-caller-token', 'utf8').trim() } catch { return '' } })()
const DATA = process.env.HUB_DATA || './data/agents/hub'
const LOCAL = process.env.TEAM_LOCAL || './local'
const OWNER = process.env.TEAM_OWNER
const FILE_MAX = 2 * 1024 * 1024
const TOTAL_MAX = 30 * 1024 * 1024

const die = (msg, code = 1) => {
  process.stderr.write(`jarvis-team: ${msg}\n`)
  process.exit(code)
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex')

function call(method, path, body) {
  return new Promise((ok, fail) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null
    const req = request({ socketPath: SOCKET, path, method, headers: { 'x-jarvis-client': CLIENT, ...(CLIENT_KEY ? { 'x-jarvis-key': CLIENT_KEY } : CALLER_TOKEN ? { 'x-jarvis-hub-token': CALLER_TOKEN } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) }, timeout: 45_000 }, (res) => {
      let b = ''
      res.on('data', (d) => (b += d))
      res.on('end', () => {
        let j = null
        try {
          j = JSON.parse(b)
        } catch {}
        ok({ status: res.statusCode, body: j })
      })
    })
    req.on('timeout', () => req.destroy(new Error('хаб не ответил')))
    req.on('error', fail)
    req.end(data)
  })
}

function parse(argv) {
  const o = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--read-only' || a === '--no-wait' || a === '--json' || a === '--no-memory' || a === '--failed') o[a.slice(2)] = true
    else if (a.startsWith('--')) {
      const [k, v] = a.includes('=') ? [a.slice(2, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a.slice(2), argv[++i]]
      if (v === undefined) die(`нет значения для --${k}`)
      o[k] = v
    } else o._.push(a)
  }
  return o
}

/** The owner of the hub's data, by name (the task folder must be the hub's to work in). */
function ownerIds() {
  if (!OWNER) die('задайте TEAM_OWNER')
  const line = readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.startsWith(`${OWNER}:`))
  if (!line) die(`нет пользователя ${OWNER}`)
  const [, , uid, gid] = line.split(':')
  return [Number(uid), Number(gid)]
}
function chownTree(p, uid, gid) {
  chownSync(p, uid, gid)
  if (lstatSync(p).isDirectory()) for (const n of readdirSync(p)) chownTree(join(p, n), uid, gid)
}

const local = (id) => join(LOCAL, id)
const meta = (id) => {
  try {
    return JSON.parse(readFileSync(join(local(id), 'meta.json'), 'utf8'))
  } catch {
    die(`нет локальной записи задачи ${id}`)
  }
}
const resultDir = (id) => join(DATA, 'jobs', id, 'work')

/** Changed, new and gone files of a finished task: what the helper left against what it was given. */
function changes(id) {
  const m = meta(id)
  const work = resultDir(id)
  const out = []
  const given = new Map(m.files.map((f) => [f.path, f]))
  const walk = (d) => {
    let names = []
    try {
      names = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of names) {
      const p = join(d, e.name)
      const rel = relative(work, p)
      if (e.isDirectory()) {
        if (!['node_modules', '.git', '.gemini', '.agents', '.codex'].includes(e.name)) walk(p)
      } else if (e.isFile()) {
        const f = given.get(rel)
        const h = sha(readFileSync(p))
        if (!f) out.push({ path: rel, change: 'new' })
        else if (f.sha256 !== h) out.push({ path: rel, change: 'changed' })
        given.delete(rel)
      }
    }
  }
  walk(work)
  for (const f of given.values()) out.push({ path: f.path, change: 'gone' })
  return out
}

function diffOf(id, path) {
  const base = join(local(id), 'base', path)
  const now = join(resultDir(id), path)
  const r = spawnSync('diff', ['-u', '--label', `a/${path}`, '--label', `b/${path}`, existsSync(base) ? base : '/dev/null', existsSync(now) ? now : '/dev/null'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return r.stdout
}
const stat = (d) => {
  let a = 0
  let r = 0
  for (const l of d.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) a++
    else if (l.startsWith('-') && !l.startsWith('---')) r++
  }
  return `+${a} -${r}`
}

function report(job, { lines = 40 } = {}) {
  const trail = (job.tried ?? []).map((t) => `${t.agent}:${t.result ?? 'running'}${t.seconds ? `(${t.seconds}s)` : ''}`).join(' → ') || '—'
  const out = [`${job.id} [${job.kind}] ${job.status}${job.doneBy ? ` by ${job.doneBy}` : ''} · tried: ${trail}`]
  if (job.note) out.push(`note: ${job.note}`)
  if (job.answer) {
    const a = job.answer.trim().split('\n')
    out.push('--- helper report ---', ...a.slice(0, lines), ...(a.length > lines ? [`… (${a.length - lines} more lines: jarvis-team show ${job.id} --lines 400)`] : []))
  } else if (job.partial && job.status !== 'done') out.push('--- notes of a helper that stopped ---', ...job.partial.trim().split('\n').slice(-lines))
  if (existsSync(join(local(job.id), 'meta.json')) && existsSync(resultDir(job.id))) {
    const ch = changes(job.id)
    out.push(`--- files: ${ch.length ? '' : 'no changes'}`)
    for (const c of ch) out.push(`  ${c.change.padEnd(7)} ${c.path}${c.change === 'gone' ? '' : `  ${stat(diffOf(job.id, c.path))}`}`)
  }
  return out.join('\n')
}

const exitFor = (job) => (job.status === 'done' ? 0 : ['queued', 'running'].includes(job.status) ? 4 : job.note?.includes('выполняет Claude') ? 3 : 2)

async function waitFor(id, minutes) {
  const end = Date.now() + minutes * 60_000
  let job
  for (;;) {
    const r = await call('GET', `/api/jobs/${id}/wait?seconds=30`)
    if (r.status !== 200) die(r.body?.error ?? `хаб ответил ${r.status}`)
    job = r.body
    if (!['queued', 'running'].includes(job.status) || Date.now() > end) return job
  }
}

async function run(o) {
  const root = realpathSync(resolve(o.root ?? process.cwd()))
  const task = o['task-file'] ? readFileSync(o['task-file'], 'utf8') : o.task
  if (!task || task.trim().length < 10) die('нужен текст задачи: --task "…" или --task-file F')
  const names = [...new Set(o._.flatMap((x) => x.split(',')).filter(Boolean))]
  // text work (a local model can do it from the task alone) may come without files
  if (!names.length && !o['read-only'] && !['analyze', 'docs', 'text', 'research'].includes(o.kind)) die('назовите файлы, которые нужны помощнику')
  // Qwen (local 3B) only for simple read-only helper work (owner TZ 06.12.2026): no code, fixes, security or money.
  if ((o.prefer === 'qwen' || o.only?.split(',').includes('qwen')) && (!['analyze', 'docs', 'text', 'research'].includes(o.kind) || !o['read-only'] && o.kind !== 'docs' && o.kind !== 'text'))
    die('Qwen — только простые задачи без изменений кода: --kind analyze|docs|text|research --read-only')
  const files = []
  let total = 0
  for (const n of names) {
    const abs = resolve(root, n)
    const rel = relative(root, abs)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) die(`файл вне --root: ${n}`)
    const st = lstatSync(abs)
    if (st.isSymbolicLink() || !st.isFile()) die(`не обычный файл: ${n}`)
    if (st.size > FILE_MAX) die(`файл больше 2 МБ: ${n}`)
    total += st.size
    if (total > TOTAL_MAX) die('файлы задачи больше 30 МБ вместе')
    const buf = readFileSync(abs)
    files.push({ path: rel.split(sep).join('/'), sha256: sha(buf), mode: st.mode & 0o777, buf })
  }
  const inbox = randomBytes(12).toString('hex')
  const dir = join(DATA, 'team-in', inbox)
  mkdirSync(join(dir, 'work'), { recursive: true, mode: 0o700 })
  for (const f of files) {
    const p = join(dir, 'work', f.path)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, f.buf, { mode: (f.mode & 0o755) | 0o600 })
  }
  // The helper's rights, not Claude's: the pack is fetched for the first helper that may take it (codex; qwen has the same).
  const project = o.project ?? 'tech'
  const memory = o['no-memory'] ? null : await contextPack({ taskRef: `team-${inbox.slice(0, 10)}`, project, task, actFor: o.prefer === 'qwen' ? 'qwen' : 'codex' })
  writeFileSync(join(dir, 'task.md'), memory ? task + packText(memory.pack) : task)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ root, files: files.map(({ buf: _b, ...f }) => f) }))
  const [uid, gid] = ownerIds()
  chownTree(join(DATA, 'team-in'), uid, gid)
  const body = { type: 'code', inbox, kind: o.kind ?? 'code', readOnly: Boolean(o['read-only']), ...(o.prefer ? { prefer: o.prefer } : {}), ...(o.only ? { only: o.only.split(',') } : {}), ...(o.verify ? { verify: o.verify } : {}), ...(o.out ? { out: o.out } : {}) }
  const r = await call('POST', '/api/jobs', body)
  if (r.status !== 201) {
    rmSync(dir, { recursive: true, force: true })
    const helpers = (r.body?.helpers ?? []).map((h) => `${h.id}: ${h.signedIn ? '' : 'нет входа '}${h.hold ? `${h.hold.kind} до ${h.hold.until ?? 'снятия владельцем'} ` : ''}сегодня ${h.today}/${h.cap}`).join('; ')
    die(`${r.body?.error ?? `хаб ответил ${r.status}`}${helpers ? ` [${helpers}]` : ''}`, r.status === 503 ? 3 : 2)
  }
  const job = r.body
  mkdirSync(join(local(job.id), 'base'), { recursive: true, mode: 0o700 })
  for (const f of files) {
    const p = join(local(job.id), 'base', f.path)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, f.buf)
  }
  writeFileSync(join(local(job.id), 'meta.json'), JSON.stringify({ id: job.id, root, kind: body.kind, createdAt: new Date().toISOString(), files: files.map(({ buf: _b, ...f }) => f) }))
  writeFileSync(join(local(job.id), 'task.md'), task)
  if (memory) {
    const actFor = o.prefer === 'qwen' ? 'qwen' : 'codex'
    const logged = await logOffered({ taskRef: job.id, actFor, items: memory.items })
    writeFileSync(join(local(job.id), 'pack.json'), JSON.stringify({ ...memory.pack, taskId: job.id, offered: memory.items, logged }, null, 1))
    process.stdout.write(`memory: ${memory.pack.status}${memory.items.length ? ` · ${memory.items.map((i) => `${i.target}#${i.id}`).join(', ')}` : ''} · ${memory.pack.contextVersion}\n`)
  }
  process.stdout.write(`${job.id} queued for ${job.order.join(' → ')}\n`)
  if (o['no-wait']) return 0
  const done = await waitFor(job.id, Number(o['wait-min'] ?? 25))
  process.stdout.write(`${report(done)}\n`)
  return exitFor(done)
}

/** A result back into the tree: as is where the original did not change since; three-way where it did; never over a conflict. */
async function apply(id, only) {
  const m = meta(id)
  const { claim } = await import(process.env.JARVIS_LOCK_MODULE ?? '../agents/tools/jarvis-lock.mjs')
  await claim(m.root)
  const want = only.length ? new Set(only) : null
  const res = []
  for (const c of changes(id)) {
    if (want && !want.has(c.path)) continue
    const target = join(m.root, c.path)
    if (c.change === 'gone') {
      res.push(`skip    ${c.path} (удалён помощником: удаляйте сами, если нужно)`)
      continue
    }
    const result = join(resultDir(id), c.path)
    const base = join(local(id), 'base', c.path)
    if (!existsSync(target)) {
      if (c.change === 'changed') {
        res.push(`CONFLICT ${c.path}: исходный файл удалён после выдачи`)
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(result, target)
      res.push(`new     ${c.path}`)
      continue
    }
    if (c.change === 'new') {
      res.push(`CONFLICT ${c.path}: такой файл уже появился в дереве`)
      continue
    }
    const cur = readFileSync(target)
    const given = m.files.find((f) => f.path === c.path)
    if (sha(cur) === given.sha256) {
      const tmp = `${target}.team-${process.pid}`
      writeFileSync(tmp, readFileSync(result))
      chmodSync(tmp, statSync(target).mode & 0o7777)
      try {
        chownSync(tmp, statSync(target).uid, statSync(target).gid)
      } catch {}
      renameSync(tmp, target)
      res.push(`applied ${c.path}`)
      continue
    }
    // the original changed meanwhile (Claude or another task): merge the helper's change into it, or leave it alone
    const merged = spawnSync('git', ['merge-file', '-p', '--diff3', target, base, result], { maxBuffer: 64 * 1024 * 1024 })
    if (merged.status === 0) {
      const tmp = `${target}.team-${process.pid}`
      writeFileSync(tmp, merged.stdout)
      chmodSync(tmp, statSync(target).mode & 0o7777)
      renameSync(tmp, target)
      res.push(`merged  ${c.path} (исходник менялся, слияние без конфликтов)`)
    } else res.push(`CONFLICT ${c.path}: исходник менялся, изменения пересекаются — не применено (jarvis-team diff ${id} ${c.path})`)
  }
  process.stdout.write(`${res.join('\n') || 'нечего применять'}\n`)
  return res.some((l) => l.startsWith('CONFLICT')) ? 2 : 0
}

/** Claude has applied and checked the result himself: the experience goes to the memory as the helper's candidates. */
async function accept(id, o) {
  if (!o.evidence || o.evidence.trim().length < 10) die('нужно --evidence "как Claude проверил результат" (тест, сверка, журнал)')
  const r = await call('GET', `/api/jobs/${id}`)
  if (r.status !== 200) die(r.body?.error ?? `хаб ответил ${r.status}`)
  const job = r.body
  if (job.status !== 'done' || !job.doneBy) die(`задача ${id} не выполнена помощником (${job.status})`)
  const packFile = join(local(id), 'pack.json')
  const pack = existsSync(packFile) ? JSON.parse(readFileSync(packFile, 'utf8')) : null
  const changed = existsSync(join(local(id), 'meta.json')) && existsSync(resultDir(id)) ? changes(id).map((c) => `${c.change} ${c.path}`) : []
  // A task JARVIS handed over by voice has no local pack: what it offered travels on the job itself (memoryRefs).
  const offered = pack?.offered ?? (job.memoryRefs ?? []).map((ref) => ({ target: ref.split('#')[0], id: Number(ref.split('#')[1]) }))
  const report = await acceptReport({ job, project: pack?.project ?? o.project ?? 'tech', evidence: o.evidence, ok: !o.failed, changed, offered, pack,
    used: typeof o.used === 'string' ? o.used.split(',').map((s) => s.trim()).filter(Boolean) : null })
  mkdirSync(local(id), { recursive: true, mode: 0o700 }) // a task JARVIS handed over by voice has no local folder yet
  writeFileSync(join(local(id), 'report.json'), JSON.stringify(report, null, 1), { mode: 0o600 })
  process.stdout.write(`${id}: ${report.verification.outcome} · executor ${report.executor} · experience block ${report.experienceBlock ? 'yes' : 'NO'}\n`)
  for (const p of report.proposals) process.stdout.write(`  ${p.key} ${p.type ?? ''} → ${p.outcome}${p.id ? ` ${p.target}#${p.id}` : ''}${p.why ? ` (${p.why})` : ''}\n`)
  process.stdout.write(`  offered experience outcome logged: ${report.usageRecorded}\n`)
  return 0
}

async function status() {
  const r = await call('GET', '/api/agents')
  if (r.status !== 200) die(`хаб ответил ${r.status}`)
  for (const a of r.body.agents.filter((x) => x.delegation?.includes('code') || x.role === 'primary')) {
    const h = a.hold ? ` · ${a.hold.kind === 'limit' ? `лимит до ${a.hold.until}` : `пауза: ${a.hold.reason}`}` : ''
    const d = a.detail ?? {}
    const sign = a.role === 'primary' ? `вход ${d.loggedIn ? 'есть' : 'нет'}${d.limitUntil ? `, лимит до ${d.limitUntil}` : ''}` : `вход ${d.loggedIn ? 'есть' : 'НЕТ'}`
    process.stdout.write(`${a.id.padEnd(7)} ${a.status.padEnd(12)} ${sign}${a.codeCap ? ` · задач сегодня ${a.codeToday}/${a.codeCap}` : ''}${a.runningJob ? ` · занят ${a.runningJob}` : ''}${h}\n`)
  }
  return 0
}

const [cmd, ...rest] = process.argv.slice(2)
const o = parse(rest)
let code = 0
try {
  if (process.getuid?.() !== 0) die('только root')
  if (cmd === 'status') code = await status()
  else if (cmd === 'run') code = await run(o)
  else if (cmd === 'wait') {
    const j = await waitFor(o._[0], Number(o['wait-min'] ?? 25))
    process.stdout.write(`${report(j)}\n`)
    code = exitFor(j)
  } else if (cmd === 'show') {
    const r = await call('GET', `/api/jobs/${o._[0]}`)
    if (r.status !== 200) die(r.body?.error ?? `хаб ответил ${r.status}`)
    process.stdout.write(`${report(r.body, { lines: Number(o.lines ?? 40) })}\n`)
    code = exitFor(r.body)
  } else if (cmd === 'diff') {
    const id = o._[0]
    const list = o._[1] ? [o._[1]] : changes(id).map((c) => c.path)
    process.stdout.write(list.map((p) => diffOf(id, p)).join(''))
  } else if (cmd === 'apply') code = await apply(o._[0], o._.slice(1))
  else if (cmd === 'cancel') {
    const r = await call('POST', `/api/jobs/${o._[0]}/cancel`, {})
    process.stdout.write(`${r.body?.status ?? r.body?.error ?? r.status}\n`)
  } else if (cmd === 'list') {
    const r = await call('GET', '/api/jobs?limit=100')
    for (const j of (r.body?.jobs ?? []).filter((x) => x.type === 'code').slice(0, 15))
      process.stdout.write(`${j.id} ${j.kind.padEnd(8)} ${j.status.padEnd(9)} ${(j.tried ?? []).map((t) => `${t.agent}:${t.result ?? '…'}`).join('→').padEnd(24)} ${j.theme.replace(/\s+/g, ' ').slice(0, 70)}\n`)
  } else if (cmd === 'accept') code = await accept(o._[0], o)
  else if (cmd === 'experience') {
    const f = join(local(o._[0]), 'report.json')
    if (!existsSync(f)) die('отчёта нет: сначала jarvis-team accept')
    process.stdout.write(readFileSync(f, 'utf8'))
  } else die('команды: status | run | wait | show | diff | apply | accept | experience | cancel | list')
} catch (e) {
  die(e?.message ?? String(e))
}
process.exit(code)
