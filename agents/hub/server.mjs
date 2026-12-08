/**
 * JARVIS agents hub: a queue of tasks for the helper agents (Codex now, others later), their states, and the results.
 *
 * - Listens on a unix socket only (no port). Caddy reaches it for https://jarvis.example.invalid/agents/ behind the site's password;
 *   the bridge reaches it as root. Nothing else on the machine can.
 * - One task runs per agent at a time; the queue is a file, so a restart loses nothing. A task that was running when the
 *   hub restart keeps saved answers and can requeue read-only text work.
 * - It never retries a task on the same agent. A refused sign-in puts the agent on hold until the owner clears it; a limit
 *   rests it until the limit's end (told by the agent, or an hour doubled on each limit in a row, at most a day), after which
 *   it takes tasks again by itself.
 * - Development tasks of the lead developer (Claude, type «code»): the hub picks the helper (Codex or Antigravity) by the kind of
 *   task, its limits and whether it is free, and hands the task to the other one — once each — when one stops on a limit or a
 *   failure. Each task works in its own folder, a copy of only the files Claude gave; Claude reviews and applies the result.
 * - It publishes nothing and does not know the Instagram queue: it makes JPEG files and keeps them. A job made «for the Instagram
 *   queue» (target instagram-photo) only says so: the courier (agents/courier, a separate service without network)
 *   takes its finished pictures to the queue's own channel and writes back here what the queue answered (item.queue).
 */
import { createServer } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, chownSync, closeSync, copyFileSync, fsyncSync, openSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, LOCAL_MODELS, byId, registerAgent } from './agents/index.mjs'
import { statusOf } from './agentState.mjs'
import { queueFields, phaseOf, nextQueued, expireJob, refreshInboxJob, findRequestJob, canRetryTextFailure, publicForDot, dotAccessNote, dotBackupDenied, textBackup, tryTextAgent, recordTextFailure, useDotBackupMemory, handOffText, recoverJob } from './jobQueue.mjs'
import { memoryPackOf, memoryRefsOf } from './jobMemory.mjs'
import { createMailFiles } from './mailFiles.mjs'
import { composeTool, createWorkflows, selectTool } from './workflows.mjs'
import { hasScope, loadClients } from './clients.mjs'
import { createDot, validProposals } from './agents/dot.mjs'
import { summaryOf, taskPrompt } from './agents/gpt.mjs'
import { DEFAULT_COPY, bannerPrompt, checkCopy, copyWords, guardCaption, guardTheme, imagePrompt, parseCopy } from './images.mjs'
import { holdOver, limitHold } from './agents/limits.mjs'
import { buildReviewInbox, REVIEW_ROOT, ReviewSnapshotError, validateBridgeCodeBody } from './jarvisReview.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA = resolve(process.env.HUB_DATA || './data/hub')
const SOCKET = resolve(process.env.HUB_SOCKET || join(DATA, 'hub.sock'))
const MAX_COUNT = Number(process.env.HUB_MAX_COUNT || 10)
const DAILY_IMAGES = Number(process.env.HUB_DAILY_IMAGES || 20)
/** Text tasks of GPT per Moscow day (the same ChatGPT Plus limit as Codex's pictures). */
const DAILY_TEXT = Number(process.env.HUB_DAILY_TEXT || 30)
const TASK_MAX = 2000
const KEEP_JOBS = 200
const FAILS_IN_ROW = 2
/** Development tasks (type code): where Claude puts a task's files before asking, their order of helpers by kind, and day caps. */
const TEAM_IN = join(DATA, 'team-in')
const CODE_KINDS = {
  code: ['codex', 'antigravity'],
  fix: ['codex', 'antigravity'],
  test: ['codex', 'antigravity'],
  review: ['antigravity', 'codex'],
  research: ['antigravity', 'codex'],
  diagnose: ['antigravity', 'codex'],
  // text work that needs no commands: local models lead (agents/local-models.json), Codex backs them up
  analyze: ['antigravity', 'codex'],
  docs: ['codex'],
  text: ['codex'],
}
/** The helpers of a kind in turn: the local models that lead it, the base order, the local models that back it up. */
function kindOrder(kind) {
  if (!CODE_KINDS[kind]) return null
  const lead = LOCAL_MODELS.filter((m) => m.lead?.includes(kind)).map((m) => m.id)
  const backup = LOCAL_MODELS.filter((m) => m.backup?.includes(kind) && !lead.includes(m.id)).map((m) => m.id)
  return [...new Set([...lead, ...CODE_KINDS[kind], ...backup])]
}
const DAILY_CODE = { codex: Number(process.env.HUB_DAILY_CODE_CODEX || 40), antigravity: Number(process.env.HUB_DAILY_CODE_AGY || 60), ...Object.fromEntries(LOCAL_MODELS.map((m) => [m.id, m.dailyCap ?? 300])) }
const CODE_ACTIVE_MAX = 8
const CODE_TASK_MAX = 100_000
/** Where finished pictures may be taken. Only one place exists: the photo queue of Yug-Transfer's Instagram. */
const TARGETS = ['instagram-photo']
/** What the queue answered for a picture, final or not. */
const QUEUE_FINAL = new Set(['added', 'duplicate', 'failed', 'skipped'])
const QUEUE_STATES = new Set([...QUEUE_FINAL, 'retry'])
/**
 * The brand style reference of Yug-Transfer (set by the owner in the panel; the courier keeps this copy equal to it). It goes to
 * Codex with every picture of a job for Yug-Transfer's Instagram, and with nothing else. Never a picture of a job, never queued.
 */
const REF_DIR = join(DATA, 'reference')
const REF_META = join(REF_DIR, 'reference.json')
const REF_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }
const REF_MAX = 10 * 1024 * 1024
function refMeta() {
  try {
    const m = JSON.parse(readFileSync(REF_META, 'utf8'))
    return REF_TYPES[m.type] && existsSync(join(REF_DIR, `current.${REF_TYPES[m.type]}`)) ? m : null
  } catch {
    return null
  }
}
const refFile = (m) => join(REF_DIR, `current.${REF_TYPES[m.type]}`)
/** The job's own copy of the reference, taken when the job was made (a later change does not alter a job half done). */
const jobRef = (j) => (j.reference ? join(DATA, 'jobs', j.id, `reference.${REF_TYPES[j.reference.type]}`) : null)

const dot = process.env.JARVIS_DOT_TOKEN ? createDot({
  data: DATA,
  socket: SOCKET,
  origin: process.env.DOT_CALLBACK_ORIGIN,
  token: process.env.JARVIS_DOT_TOKEN,
  timeout: 900_000,
  production: true,
  onClaim: saveClaim,
  log: (...args) => log(...args),
}) : null
if (dot) registerAgent(dot.agent)
mkdirSync(join(DATA, 'jobs'), { recursive: true, mode: 0o700 })
const STATE_FILE = join(DATA, 'state.json')
const log = (...a) => console.log('[hub]', ...a)

/** @type {{jobs: any[], agents: Record<string, {hold: null | {kind: string, reason: string, at: string}}>, daily: Record<string, number>}} */
let state = { jobs: [], agents: {}, daily: {} }
try {
  state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }
} catch {}
const save = () => {
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flush: true })
  renameSync(tmp, STATE_FILE)
  const directory = openSync(DATA, 'r')
  try { fsyncSync(directory) } finally { closeSync(directory) }
}
const now = () => new Date().toISOString()
const today = () => new Date().toLocaleDateString('sv', { timeZone: 'Europe/Moscow' })

/** The agent's hold, if any; a limit whose rest is over is lifted here (kept as lastLimit: a limit again soon rests longer). */
function holdOf(id) {
  const h = state.agents[id]?.hold ?? null
  if (h && holdOver(h)) {
    state.agents[id] = { hold: null, lastLimit: h }
    save()
    log(`${id}: the limit rest is over (${h.until}); it takes tasks again`)
    return null
  }
  return h
}
/** The hold for what an agent answered: a limit rests until its end, a refused sign-in waits for the owner. */
const holdFor = (id, res) => res.kind === 'limit'
  ? limitHold(res.error, res.detail ?? res.error, state.agents[id]?.lastLimit ?? state.agents[id]?.hold ?? null)
  // a local service that does not answer: ten minutes, then it is tried again (once per task, as always)
  : res.kind === 'down' ? { kind: 'down', reason: res.error, at: now(), until: new Date(Date.now() + 10 * 60_000).toISOString() }
  : { kind: res.kind, reason: res.error, at: now() }

function saveClaim(job) {
  job.items[0].status = 'running'
  save()
}

// A completed answer may have made it to disk before the terminal state.
for (const j of state.jobs) {
  Object.assign(j, queueFields(j))
  if (j.acceptedAt === undefined && j.agent !== 'dot') j.acceptedAt = j.startedAt ?? null
  recoverJob(j, now(), () => {
    try { return readFileSync(join(DATA, 'jobs', j.id, 'answer.md'), 'utf8') } catch { return null }
  }, summaryOf, byId)
  // A queued handoff persisted by an older hub must pass the same Dot checks before dispatch.
  if (j.status === 'queued' && j.type === 'text' && j.agent === 'dot' && j.tried?.[0]?.agent === 'gpt') {
    if (publicForDot(j.task)) useDotBackupMemory(j)
    else failDotBackup(j, now())
  }
}
save()

const toolRunning = new Set()
const running = new Map() // agentId -> {jobId, child, cancelled}

/** A finished picture of a queue job that the queue has not answered for for good yet. */
const awaitingQueue = (j, i) => Boolean(j.target) && j.status !== 'cancelled' && i.status === 'done' && Boolean(i.jpg) && !QUEUE_FINAL.has(i.queue?.state)
/**
 * A job is over for good: its pictures are made (or it stopped) and, for a queue job, the queue has answered for each.
 * Only then is it told to the owner (the bridge's notices) — once: `announcedAt`.
 */
const busyJob = (x) => x.status === 'queued' || x.status === 'running' || (x.status !== 'cancelled' && x.items.some((i) => awaitingQueue(x, i)))
/** How a queue job's pictures stand in the queue: what was added, already there, refused, still on its way. */
function queueSummary(j) {
  if (!j.target) return null
  const done = j.items.filter((i) => i.status === 'done')
  const by = (s) => done.filter((i) => i.queue?.state === s).length
  return { target: j.target, added: by('added'), duplicate: by('duplicate'), failed: by('failed'), skipped: by('skipped'), pending: done.filter((i) => awaitingQueue(j, i)).length }
}

function publicJob(j) {
  return {
    id: j.id,
    agent: j.agent,
    type: j.type,
    ...(j.memoryRefs?.length ? { memoryRefs: j.memoryRefs } : {}),
    ...(j.research ? { research: true } : {}),
    ...(j.type === 'text' && j.tried ? { tried: j.tried } : {}),
    ...(j.workflow ? { workflow: true, ...(j.workflowWait ? { workflowWait: true, workflowStep: j.workflow.next } : {}) } : {}),
    theme: j.theme,
    count: j.count,
    target: j.target ?? null,
    reference: j.reference ? { sha256: j.reference.sha256 } : null,
    scenes: j.scenes ?? null,
    caption: j.caption ?? null,
    status: j.status,
    phase: phaseOf(j),
    acceptedAt: j.acceptedAt ?? null,
    ...queueFields(j),
    settled: !busyJob(j) && j.status !== 'waiting-confirmation',
    notify: Boolean(j.notify),
    announcedAt: j.announcedAt ?? null,
    note: j.note ?? null,
    createdAt: j.createdAt,
    startedAt: j.startedAt ?? null,
    finishedAt: j.finishedAt ?? null,
    by: j.by,
    queue: queueSummary(j),
    // a text task (GPT): what was asked, the answer, its spoken summary and the tools it called
    ...(j.type === 'text' ? { task: j.task, answer: j.items[0]?.text ?? null, summary: j.items[0]?.summary ?? null, tools: j.items[0]?.tools ?? [], doneBy: j.status === 'done' ? j.doneBy ?? j.agent : null } : {}),
    // a development task of Claude: who tried it in turn, who did it, the helper's report and the notes of one that stopped
    ...(j.type === 'code' ? { kind: j.kind, readOnly: Boolean(j.readOnly), order: j.order, tried: j.tried, doneBy: j.doneBy ?? null, answer: j.items[0]?.text ?? null, partial: j.partial ?? null, work: `jobs/${j.id}/work` } : {}),
    items: j.items.map((i) => ({ n: i.n, status: i.status, seconds: i.seconds ?? null, error: i.error ?? null, file: i.jpg ? `jobs/${j.id}/${i.n}.jpg` : null, width: i.width ?? null, height: i.height ?? null, bytes: i.bytes ?? null, queue: i.queue ?? null })),
  }
}

/**
 * What can honestly be said about a helper (owner TZ 07.12.2026, §7): a registry entry or a sign-in file is not
 * «available». The verdict rests on facts the hub has — its hold, the sign-in/installation check, its daily cap,
 * and the last REAL job it finished and how. Nothing here calls the helper.
 */
const RESPONDED_MS = 24 * 3600_000
function lastRunOf(id) {
  let last = null
  for (const j of state.jobs) {
    if ((j.doneBy ?? j.agent) !== id || !j.finishedAt || !['done', 'failed', 'error'].includes(j.status)) continue
    if (!last || j.finishedAt > last.finishedAt) last = j
  }
  return last ? { jobId: last.id, at: last.finishedAt, ok: last.status === 'done', error: last.status === 'done' ? null : String(last.error ?? last.note ?? '').slice(0, 160) } : null
}
function verdictOf(a, { status, st, underCap, hold }) {
  const lastRun = lastRunOf(a.id)
  const when = (iso) => iso ? new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : ''
  const said = (verdict, verdictText) => ({ verdict, verdictText, lastRun })
  if (st?.error) return said('unverified', `статус не проверен: ${String(st.error).slice(0, 80)}`)
  if (status === 'busy') return said('busy', 'выполняет задачу')
  if (status === 'unknown') return said('unverified', 'статус не проверен: помощник не сообщил ни о входе, ни о доступности')
  if (status === 'limited' || !underCap) return said('limit', `исчерпан лимит${hold?.until ? ` до ${when(hold.until)}` : ' на сегодня'}`)
  if (status === 'unauthorized') return said('auth-error', 'ошибка авторизации: нужен вход')
  if (status === 'unavailable' || status === 'down') return said('unavailable', `временно недоступен${hold?.reason ? `: ${hold.reason}` : ''}`)
  if (a.role === 'primary') return said(status === 'ready' ? 'responding' : 'unverified', status === 'ready' ? 'основная модель, на связи' : 'статус не проверен')
  if (lastRun && !lastRun.ok) return said('integration-fault', `последний запуск ${when(lastRun.at)} завершился ошибкой: ${lastRun.error || 'без описания'}`)
  // within the last 24 h and not in the future (a wrong clock or record must not make a helper «answering»)
  const age = lastRun ? Date.now() - Date.parse(lastRun.at) : NaN
  if (age >= 0 && age <= RESPONDED_MS) return said('responding', `доступен и отвечает: последний успешный запуск ${when(lastRun.at)}`)
  if (status === 'ready') return said('connected', `подключён${lastRun ? `, последний успешный запуск ${when(lastRun.at)}` : ', реальных запусков не было'}; отклик сейчас не проверялся`)
  return said('registered', 'зарегистрирован, подключение не подтверждено')
}

async function agentView(a) {
  const hold = holdOf(a.id)
  const st = await a.status().catch((e) => ({ error: e.message }))
  const r = running.get(a.id)
  const queued = state.jobs.filter((j) => j.agent === a.id && j.status === 'queued').length
  if (a.id === 'chatgpt') return {
    id: a.id, title: a.title, role: a.role, capabilities: a.capabilities, delegation: [],
    routable: false, underCap: true, status: st.state, verdict: 'registered', verdictText: st.note,
    lastRun: lastRunOf(a.id), hold, busy: false, runningJob: null, queued, detail: st,
  }
  const status = statusOf(a, st, { hold, busy: Boolean(r || toolRunning.has(a.slot ?? a.id)) })
  const delegation = a.role === 'executor' && (typeof a.run === 'function' || typeof a.code === 'function') ? a.delegation ?? [] : []
  const underCap = (a.id !== 'gpt' || (state.dailyText?.[today()] ?? 0) < DAILY_TEXT)
    && (a.id !== 'codex' || (state.daily[today()] ?? 0) < DAILY_IMAGES)
    && (a.id !== 'antigravity' || codeToday(a.id) < DAILY_CODE.antigravity)
  const routable = delegation.length > 0 && underCap && ['ready', 'busy'].includes(status)
  const { verdict, verdictText, lastRun } = verdictOf(a, { status, st, underCap, hold })
  return { id: a.id, title: a.title, role: a.role, capabilities: a.capabilities, delegation, routable, underCap, status, verdict, verdictText, lastRun, hold, busy: status === 'busy', runningJob: r?.jobId ?? null, queued, detail: st, imagesToday: a.id === 'codex' ? (state.daily[today()] ?? 0) : undefined, dailyCap: a.id === 'codex' ? DAILY_IMAGES : undefined, ...(a.id === 'gpt' ? { tasksToday: state.dailyText?.[today()] ?? 0, tasksCap: DAILY_TEXT } : {}), ...(a.id in DAILY_CODE ? { codeToday: codeToday(a.id), codeCap: DAILY_CODE[a.id] } : {}) }
}

/**
 * The Instagram banner of Yug-Transfer, 1080×1350, in the approved layout (agents/brand/banner.mjs): Codex's
 * background, the original logo and contacts, and this banner's own texts — fitted, checked for overlaps and the edges. A
 * banner that cannot be drawn is null, and nothing goes to the queue.
 */
const BRAND_DIR = process.env.HUB_BRAND_DIR || join(HERE, '../brand')
const runCmd = (cmd, args, { input = null, ms = 60_000 } = {}) =>
  new Promise((resolve) => {
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: DATA,
      LANG: 'C.UTF-8',
      BRAND_PLAYWRIGHT_MANIFEST: process.env.BRAND_PLAYWRIGHT_MANIFEST ?? '',
      BRAND_CHROME: process.env.BRAND_CHROME ?? '',
      BRAND_LOGO: process.env.BRAND_LOGO ?? '',
      BRAND_PHONE: process.env.BRAND_PHONE ?? '',
      BRAND_SITE: process.env.BRAND_SITE ?? '',
      BRAND_TELEGRAM: process.env.BRAND_TELEGRAM ?? '',
    }
    const c = spawn(cmd, args, { env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    let out = ''
    c.stdout.on('data', (d) => (out += d))
    c.stderr.on('data', (d) => (out += d))
    const t = setTimeout(() => c.kill('SIGKILL'), ms)
    c.on('error', () => (clearTimeout(t), resolve({ code: -1, out })))
    c.on('close', (code) => (clearTimeout(t), resolve({ code, out })))
    c.stdin?.on('error', () => {})
    if (input !== null) c.stdin.end(input)
  })
async function composeBanner(png, jpg, copy, dir, n) {
  const copyFile = join(dir, `${n}.copy.json`)
  const shot = join(dir, `${n}.banner.png`)
  writeFileSync(copyFile, JSON.stringify(copy), { mode: 0o600 })
  rmSync(shot, { force: true })
  const r = await runCmd('node', [join(BRAND_DIR, 'banner.mjs'), copyFile, png, shot])
  if (r.code !== 0 || !existsSync(shot)) return { bytes: null, why: r.out.replace(/\s+/g, ' ').slice(-240) }
  const j = await runCmd('ffmpeg', ['-v', 'error', '-y', '-i', shot, '-map_metadata', '-1', '-pix_fmt', 'yuvj420p', '-q:v', '2', '-frames:v', '1', jpg])
  rmSync(shot, { force: true })
  return { bytes: j.code === 0 && existsSync(jpg) ? statSync(jpg).size : null, why: j.code === 0 ? '' : 'JPEG не записан' }
}
/** Russian spelling of the copy (hunspell ru_RU, offline). Unknown words, or null when there is no dictionary to ask. */
const KNOWN_WORDS = /^(минивэн|трансфер|юг|онлайн|телеграм)/i
async function misspelled(words) {
  // the words as written (a proper name keeps its capital: «России»); ё as е, as the dictionary has it
  const list = [...new Set(words.map((w) => w.replace(/ё/g, 'е').replace(/Ё/g, 'Е')).flatMap((w) => w.split('-')).filter((w) => w.length > 1))]
  if (!list.length) return []
  const r = await runCmd('hunspell', ['-d', 'ru_RU', '-l'], { input: list.join('\n') + '\n', ms: 15_000 })
  if (r.code !== 0) return null
  return r.out.split('\n').map((w) => w.trim()).filter((w) => w && !KNOWN_WORDS.test(w))
}
/** What recent banners said — so Codex does not say it again. */
function recentCopy(limit = 40) {
  const out = []
  for (const j of [...state.jobs].reverse()) for (const i of [...j.items].reverse()) if (i.copySource === 'codex' && i.copy) out.push(`${i.copy.headline} ${i.copy.plate} — ${i.copy.subtitle}`)
  return out.slice(0, limit)
}

function convertToJpeg(png, jpg) {
  return new Promise((resolve) => {
    // 4:5 .. 1.91:1 is what Instagram takes: a picture outside it is cut to the nearest edge, centred. Metadata is dropped.
    const vf = "crop='if(lt(iw/ih,0.8),iw,if(gt(iw/ih,1.91),ih*1.91,iw))':'if(lt(iw/ih,0.8),iw/0.8,ih)'"
    const tryQ = (q) => {
      const c = spawn('ffmpeg', ['-v', 'error', '-y', '-i', png, '-vf', vf, '-map_metadata', '-1', '-pix_fmt', 'yuvj420p', '-q:v', String(q), '-frames:v', '1', jpg], { stdio: 'ignore' })
      c.on('error', () => resolve(null))
      c.on('close', (code) => {
        if (code !== 0 || !existsSync(jpg)) return resolve(null)
        const b = statSync(jpg).size
        if (b > 7.5 * 1024 * 1024 && q < 12) return tryQ(q + 3)
        resolve(b)
      })
    }
    tryQ(2)
  })
}
const probe = (f) =>
  new Promise((resolve) => {
    const c = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name', '-of', 'csv=p=0', f], { stdio: ['ignore', 'pipe', 'ignore'] })
    let o = ''
    c.stdout.on('data', (d) => (o += d))
    c.on('close', () => {
      const [codec, w, h] = o.trim().split(',')
      resolve({ codec, width: Number(w), height: Number(h) })
    })
    c.on('error', () => resolve(null))
  })

async function runImages(job) {
  const agent = byId(job.agent)
  const dir = join(DATA, 'jobs', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let fails = 0
  for (const it of job.items) {
    const slot = running.get(job.agent)
    if (slot?.cancelled) {
      it.status = 'cancelled'
      continue
    }
    if ((state.daily[today()] ?? 0) >= DAILY_IMAGES) {
      job.status = 'limit'
      job.note = `Дневной предел JARVIS: ${DAILY_IMAGES} картинок. Остальное не запущено.`
      for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
      return
    }
    it.status = 'running'
    save()
    const png = join(dir, `${it.n}.png`)
    const ref = jobRef(job)
    const withRef = Boolean(ref && existsSync(ref))
    // a job for the Instagram queue is a banner: Codex makes the background, the server lays the brand layer over it
    const prompt = job.target ? bannerPrompt(job.theme, it.n, job.count, job.scenes?.[it.n - 1] ?? '', withRef, recentCopy()) : imagePrompt(job.theme, it.n, job.count, job.scenes?.[it.n - 1] ?? '', withRef)
    const res = await agent.run({ prompt, outPng: png, images: withRef ? [ref] : [] }, localRunContext(job, slot))
    if (running.get(job.agent)?.cancelled) {
      it.status = 'cancelled'
      continue
    }
    if (!res.ok) {
      it.status = 'failed'
      it.error = res.error
      if (res.kind === 'limit' || res.kind === 'unauthorized') {
        state.agents[job.agent] = { hold: holdFor(job.agent, res) }
        job.status = res.kind === 'limit' ? 'limit' : 'unauthorized'
        job.note = `${res.error} Остальные картинки не запущены, повторов не будет.`
        for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
        return
      }
      if (++fails >= FAILS_IN_ROW) {
        job.status = 'failed'
        job.note = `${FAILS_IN_ROW} сбоя подряд: ${res.error} Остальное не запущено.`
        for (const r of job.items) if (r.status === 'queued') r.status = 'skipped'
        return
      }
      continue
    }
    fails = 0
    state.daily[today()] = (state.daily[today()] ?? 0) + 1
    const jpg = join(dir, `${it.n}.jpg`)
    // a queue job: the finished banner is <n>.jpg (the only file the courier takes); a failed layer leaves no <n>.jpg at all
    let bytes = null
    if (job.target) {
      // the banner's own copy, written by Codex with the picture; checked; the approved text of the reference if it fails
      let copy = null
      let note = null
      const proposed = parseCopy(res.text)
      const checked = checkCopy(proposed)
      if (checked.ok) {
        const bad = await misspelled(copyWords(checked.copy))
        if (bad && bad.length) note = `орфография: ${bad.slice(0, 5).join(', ')}`
        else copy = checked.copy
      } else note = checked.error
      // what Codex proposed and was not used, kept for a look afterwards
      if (!copy && proposed) it.copyRejected = proposed
      let made = copy ? await composeBanner(png, jpg, copy, dir, it.n) : { bytes: null }
      if (copy && !made.bytes) note = `не уложился в макет: ${made.why}`
      if (!made.bytes) {
        copy = { ...DEFAULT_COPY, benefits: [...DEFAULT_COPY.benefits] }
        it.copySource = 'approved'
        made = await composeBanner(png, jpg, copy, dir, it.n)
      } else it.copySource = 'codex'
      it.copy = copy
      if (note) {
        it.copyNote = note
        log(`job ${job.id} picture ${it.n}: Codex's copy not used (${note}); the approved text`)
      }
      bytes = made.bytes
    } else bytes = await convertToJpeg(png, jpg)
    const info = bytes ? await probe(jpg) : null
    const right = info && info.codec === 'mjpeg' && (!job.target || (info.width === 1080 && info.height === 1350))
    if (!bytes || !right) {
      rmSync(jpg, { force: true })
      it.status = 'failed'
      it.error = job.target ? 'Фирменное оформление не наложено: баннер не собран, в очередь не отправлен.' : 'Картинка создана, но не преобразована в JPEG.'
      log(`job ${job.id} picture ${it.n}: ${it.error}`)
      continue
    }
    Object.assign(it, { status: 'done', seconds: res.seconds, jpg: true, png: true, width: info.width, height: info.height, bytes, usage: res.usage, ...(job.target ? { banner: true } : {}) })
    save()
  }
  job.status = job.items.every((i) => i.status === 'done') ? 'done' : running.get(job.agent)?.cancelled ? 'cancelled' : job.items.some((i) => i.status === 'done') ? 'partial' : 'failed'
}

function localRunContext(job, slot) {
  return { onChild(child, spawned = child) {
    slot.child = child
    const started = () => {
      job.acceptedAt ??= now()
      job.attempts++
      save()
    }
    if (spawned.once && !spawned.pid) spawned.once('spawn', started)
    else started()
  } }
}

function writeAnswer(dir, answer) {
  const file = join(dir, 'answer.md')
  writeFileSync(file + '.tmp', answer, { mode: 0o600, flush: true })
  renameSync(file + '.tmp', file)
}

async function availableTextBackup(job) {
  const backup = byId(textBackup(job))
  if (!backup) return null
  const view = await agentView(backup)
  return view.underCap && ['ready', 'busy'].includes(view.status) ? backup : null
}

function failDotBackup(job, at) {
  recordTextFailure(job, at, 'access', dotAccessNote)
  Object.assign(job, { status: 'failed', finishedAt: at, note: dotAccessNote })
  Object.assign(job.items[0], { status: 'failed', error: dotAccessNote })
}

async function reassignText(job, kind, reason, expectedStatus) {
  const backup = await availableTextBackup(job)
  if (job.status !== expectedStatus || (expectedStatus === 'running' && running.get(job.agent)?.cancelled)) return false
  if (expireJob(job, now())) {
    save()
    return false
  }
  if (dotBackupDenied(job)) failDotBackup(job, now())
  else if (!backup || !handOffText(job, backup, now(), kind, reason)) return false
  save()
  setImmediate(pump)
  return true
}

/** A text task of GPT: one run, its answer kept in the job (and as answer.md beside it). */
async function runText(job) {
  const agent = byId(job.agent)
  const it = job.items[0]
  const slot = running.get(job.agent)
  if (agent.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) {
    const reason = `Дневной предел JARVIS: ${DAILY_TEXT} заданий GPT.`
    if (await reassignText(job, 'limit', reason, 'running') || job.status !== 'running') return
    if (slot.cancelled) {
      it.status = job.status = 'cancelled'
      return
    }
    recordTextFailure(job, now(), 'limit', reason)
    it.status = 'skipped'
    job.status = 'limit'
    job.note = reason
    return
  }
  tryTextAgent(job, now())
  if (!agent.callbackJobs) it.status = 'running'
  save()
  const res = await agent.run(agent.callbackJobs ? { job } : { prompt: taskPrompt(job.task + (job.memoryPack ?? '')) },
    agent.callbackJobs ? { onChild(child) {
      slot.child = child
      job.attempts++
      save()
    } } : localRunContext(job, slot))
  if (running.get(job.agent)?.cancelled) {
    it.status = 'cancelled'
    job.status = 'cancelled'
    return
  }
  if (!res.ok) {
    if (res.receipt) job.dotReceipt = res.receipt
    const held = ['limit', 'unauthorized'].includes(res.kind)
    if (held) state.agents[job.agent] = { hold: holdFor(job.agent, res) }
    if (expireJob(job, now())) return
    if (canRetryTextFailure(res.kind)) {
      if (await reassignText(job, res.kind, res.error, 'running') || job.status !== 'running') return
    }
    if (slot.cancelled) {
      it.status = job.status = 'cancelled'
      return
    }
    recordTextFailure(job, now(), res.kind ?? 'failed', res.error)
    Object.assign(it, { status: 'failed', error: res.error })
    job.status = held ? res.kind : 'failed'
    job.note = held ? `${res.error} Повторов не будет.` : res.error
    return
  }
  if (agent.id === 'gpt') state.dailyText = { [today()]: (state.dailyText?.[today()] ?? 0) + 1 }
  const dir = join(DATA, 'jobs', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeAnswer(dir, res.text)
  if (res.receipt) job.dotReceipt = res.receipt
  if (res.proposals !== undefined) job.proposals = res.proposals
  Object.assign(it, { status: 'done', seconds: res.seconds, usage: res.usage, text: res.text, summary: summaryOf(res.text), tools: res.tools })
  job.status = 'done'
  job.note = null
}

async function workflowInventory(wanted) {
  return Promise.all(AGENTS.map(async a => {
    const view = await agentView(a)
    const tools = a.tools && ['ready', 'busy'].includes(view.status) ? await a.tools(wanted) : []
    return { ...view, tools }
  }))
}

const workflows = createWorkflows({
  state, save, inventory: workflowInventory,
  // the letters' files, kept by their SHA-256 apart from the job state (owner TZ 07.12.2026, item 4)
  files: createMailFiles(join(DATA, 'mail-files')),
  spawnResearch(agentId, task, parent) {
    const agent = byId(agentId)
    return createTextJob(agent, { task, by: 'jarvis', notify: false, research: agent.callbackJobs === true, parent }).job
  },
  async invoke(agentId, payload) {
    const agent = byId(agentId)
    const slot = agent?.slot ?? agentId
    if (!agent?.invokeTool || toolRunning.has(slot) || [...running.keys()].some(id => (byId(id)?.slot ?? id) === slot))
      return { unavailable: true }
    toolRunning.add(slot)
    try {
      return await agent.invokeTool(payload)
    } finally {
      toolRunning.delete(slot)
      setImmediate(pump)
    }
  },
  cancelChild(id) {
    const job = state.jobs.find(j => j.id === id)
    if (job?.status === 'queued') {
      job.status = 'cancelled'
      job.finishedAt = now()
      job.items[0].status = 'cancelled'
    }
    const current = job && running.get(job.agent)
    if (current?.jobId === id) {
      current.cancelled = true
      current.child?.kill('SIGTERM')
    }
  },
})

let pumping = false
async function pump() {
  if (pumping) return
  pumping = true
  try {
    const at = now()
    let expired = false
    for (const job of state.jobs) {
      if (job.agent === 'chatgpt' ? refreshInboxJob(job, at)
        : !job.workflow && job.status === 'queued' && expireJob(job, at)) expired = true
    }
    if (expired) save()
    for (const a of AGENTS) {
      if (!(a.run || a.code) || running.has(a.id) || toolRunning.has(a.slot ?? a.id)) continue
      // agents on one sign-in (Codex and GPT: one ChatGPT Plus) never run at the same time
      const slotOf = (x) => x?.slot ?? x?.id
      if ([...running.keys()].some((id) => slotOf(byId(id)) === slotOf(a))) continue
      const hold = holdOf(a.id)
      if (hold) {
        const queuedHere = j => j.agent === a.id && j.status === 'queued' && !j.resumeDot
        const denied = nextQueued(state.jobs, j => queuedHere(j) && dotBackupDenied(j))
        if (denied) {
          failDotBackup(denied, now())
          save()
        }
        const job = nextQueued(state.jobs, j => queuedHere(j) && textBackup(j))
        if (job) await reassignText(job, hold.kind, hold.reason, 'queued')
        continue
      }
      const codeJob = codeJobFor(a)
      const job = nextQueued(state.jobs, j => j === codeJob || (j.agent === a.id && j.status === 'queued' && !j.workflow))
      if (!job) continue
      // A child job needs a ready helper; any other non-code job is not started on a helper whose state is unknown
      // (it reported no sign of being signed in or available — codex re-audit 07.12.2026). Code jobs have their own
      // order of helpers and move on to the next one.
      const view = job.parent || job.type !== 'code' ? await agentView(a) : null
      if (job.status !== 'queued') continue
      if (expireJob(job, now())) {
        save()
        continue
      }
      const unavailable = view && (job.parent ? view.status !== 'ready' : view.status === 'unknown'
        || (job.type === 'text' && ['gpt', 'dot'].includes(a.id) && ['down', 'unauthorized', 'limited'].includes(view.status)))
      if (unavailable) {
        if (job.resumeDot && a.id === 'dot') continue
        const reason = view.status === 'unknown' ? 'Исполнитель не сообщил о подключении: статус не проверен, задача не запущена.' : 'Подключение исполнителя недоступно.'
        if (await reassignText(job, view.status, reason, 'queued') || job.status !== 'queued') {
          save()
          continue
        }
        if (job.tried && job.type === 'text') recordTextFailure(job, now(), view.status, reason)
        job.status = 'failed'
        job.items[0].status = 'failed'
        job.note = reason
        job.finishedAt = now()
        save()
        continue
      }
      if (job.status !== 'queued' || toolRunning.has(a.slot ?? a.id)) continue
      running.set(a.id, { jobId: job.id, child: null, cancelled: false })
      if (job.type === 'code') {
        job.agent = a.id
        job.tried.push({ agent: a.id, at: now() })
      }
      if (job.resumeDot) delete job.resumeDot
      job.status = 'running'
      job.startedAt = now()
      save()
      log(`job ${job.id} started on ${a.id}: ${job.type === 'text' ? 'text task' : job.type === 'code' ? `development task (${job.kind})` : `${job.count} image(s)`}`)
      ;(job.type === 'text' ? runText(job) : job.type === 'code' ? runCode(job) : runImages(job))
        .catch((e) => {
          job.status = 'failed'
          job.note = `Внутренняя ошибка: ${String(e?.message ?? e).slice(0, 200)}`
        })
        .finally(() => {
          // A task handed to the next helper is still queued.
          if (job.status !== 'queued') job.finishedAt = now()
          running.delete(a.id)
          log(`job ${job.id} ${job.status}`)
          const recent = new Set(state.jobs.slice(-KEEP_JOBS))
          const children = new Set(state.jobs.map(j => j.workflow?.child).filter(Boolean))
          state.jobs = state.jobs.filter((j) => recent.has(j) || children.has(j.id) || (j.requestKey && Date.now() - Date.parse(j.createdAt) < 24 * 3_600_000) || busyJob(j)
            || (j.by === 'chatgpt-gateway' && Date.now() - Date.parse(j.createdAt) < 24 * 3_600_000)
            || j.status === 'waiting-confirmation' || (j.notify && !j.announcedAt))
          save()
          setImmediate(pump)
        })
    }
  } finally {
    pumping = false
  }
}

/** A text task for GPT: the owner's words, plain text, at most TASK_MAX characters. */

function createTextJob(a, { task, by, notify, research = false, parent, memoryRefs = [], memoryPack = '', memoryAudience, backupMemoryRefs = [], backupMemoryPack = '', queue = {}, initialBackup = null, initialFailure = null }) {
  const t = typeof task === 'string' ? task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim() : ''
  if (t.length < 3) return { error: 'Нужен текст задачи.', code: 400 }
  if (t.length > TASK_MAX) return { error: `Задача длиннее ${TASK_MAX} знаков.`, code: 422 }
  const hold = holdOf(a.id)
  const accessDenied = initialFailure && dotBackupDenied({ type: 'text', agent: a.id, task: t })
  if (hold && !initialBackup && !accessDenied) return { error: `${a.title} на паузе: ${hold.reason} ${hold.until ? `Снова доступен с ${hold.until}.` : 'Нужно снять паузу владельцу.'}`, code: 409 }
  if (!initialBackup && !accessDenied && a.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) return { error: `Дневной предел ${DAILY_TEXT} заданий GPT исчерпан.`, code: 429 }
  if (state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length >= 5) return { error: 'В очереди уже пять задач.', code: 429 }
  backupMemoryRefs = memoryRefsOf(backupMemoryRefs)
  backupMemoryPack = memoryPackOf(backupMemoryPack)
  const job = {
    id: `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
    agent: a.id,
    type: 'text',
    memoryAudience,
    ...(research ? { research: true } : {}),
    theme: t.slice(0, 300),
    task: t,
    count: 1,
    ...(memoryRefsOf(memoryRefs).length ? { memoryRefs: memoryRefsOf(memoryRefs) } : {}),
    ...(memoryRefsOf(memoryRefs).length && memoryPackOf(memoryPack) ? { memoryPack: memoryPackOf(memoryPack) } : {}),
    ...(backupMemoryRefs.length ? { backupMemoryRefs } : {}),
    ...(backupMemoryRefs.length && backupMemoryPack ? { backupMemoryPack } : {}),
    ...(notify === true ? { notify: true } : {}),
    status: 'queued',
    acceptedAt: null,
    by,
    createdAt: now(),
    items: [{ n: 1, status: 'queued' }],
  }
  if (parent) {
    parent.workflow.child = job.id
    job.parent = parent.id
    job.readOnlyResearch = parent.workflow.steps[parent.workflow.next]?.effect === 'read'
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  if (accessDenied) failDotBackup(job, now())
  else if (initialBackup) handOffText(job, initialBackup, now(), initialFailure ?? hold?.kind ?? 'down', hold?.reason ?? 'Выбранный исполнитель сейчас недоступен.')
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job }
}

function createJob({ agent, type, theme, count, by, target = null, scenes = null, caption = null, notify = false, task = null, memoryRefs = [], memoryPack = '', backupMemoryRefs, backupMemoryPack, queue, initialBackup, initialFailure }) {
  const a = byId(agent || 'codex')
  if (!a || !a.run) return { error: 'Нет такого исполнителя.', code: 400 }
  if (type === 'text') return a.capabilities.includes('text') ? createTextJob(a, { task, by, notify, memoryRefs, memoryPack, backupMemoryRefs, backupMemoryPack, queue, initialBackup, initialFailure }) : { error: 'Этот агент не выполняет текстовые задачи.', code: 400 }
  if (!a.capabilities.includes('images') && a.capabilities.includes('text')) return { error: 'Этот агент выполняет только текстовые задачи (type: text).', code: 400 }
  if (type !== 'images') return { error: 'Этот агент умеет только: images.', code: 400 }
  if (!a.capabilities.includes('images')) return { error: 'Агент не умеет создавать картинки.', code: 400 }
  const n = Number(count)
  if (!Number.isInteger(n) || n < 1 || n > MAX_COUNT) return { error: `Число картинок: от 1 до ${MAX_COUNT}.`, code: 400 }
  const g = guardTheme(theme)
  if (!g.ok) return { error: g.error, code: 422 }
  if (target !== null && target !== undefined && !TARGETS.includes(target)) return { error: 'Картинки можно передать только в очередь фото Instagram (instagram-photo).', code: 400 }
  // the series concept: one scene per picture, each checked as a theme is
  let sceneList = null
  if (scenes !== null && scenes !== undefined) {
    if (!Array.isArray(scenes) || scenes.length > n || scenes.some((s) => typeof s !== 'string')) return { error: `Сцены серии: список строк, не больше ${n}.`, code: 400 }
    sceneList = []
    for (const s of scenes) {
      const gs = guardTheme(s)
      if (!gs.ok) return { error: `Сцена ${sceneList.length + 1}: ${gs.error}`, code: 422 }
      sceneList.push(gs.theme)
    }
  }
  let text = null
  if (caption !== null && caption !== undefined && caption !== '') {
    if (!target) return { error: 'Подпись нужна только картинкам для очереди Instagram.', code: 400 }
    const gc = guardCaption(caption)
    if (!gc.ok) return { error: gc.error, code: 422 }
    text = gc.caption
  }
  const hold = holdOf(a.id)
  if (hold) return { error: `${a.title} на паузе: ${hold.reason} ${hold.until ? `Снова доступен с ${hold.until}.` : 'Нужно снять паузу владельцу.'}`, code: 409 }
  if ((state.daily[today()] ?? 0) + n > DAILY_IMAGES) return { error: `Дневной предел ${DAILY_IMAGES} картинок: сегодня уже ${state.daily[today()] ?? 0}.`, code: 429 }
  if (state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length >= 5) return { error: 'В очереди уже пять задач.', code: 429 }
  const job = {
    id: `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
    agent: a.id,
    type,
    theme: g.theme,
    count: n,
    ...(target ? { target, caption: text ?? '' } : {}),
    ...(sceneList?.length ? { scenes: sceneList } : {}),
    // JARVIS tells the owner by voice when it is over (the bridge's notices); jobs from before this never are
    ...(notify === true ? { notify: true } : {}),
    status: 'queued',
    by,
    createdAt: now(),
    items: Array.from({ length: n }, (_, i) => ({ n: i + 1, status: 'queued' })),
  }
  // a job for Yug-Transfer's Instagram takes the brand style reference as it is now, if the owner set one; others never do
  const ref = target ? refMeta() : null
  if (ref) {
    try {
      const dir = join(DATA, 'jobs', job.id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      copyFileSync(refFile(ref), join(dir, `reference.${REF_TYPES[ref.type]}`))
      job.reference = { sha256: ref.sha256, type: ref.type }
    } catch (e) {
      log(`job ${job.id}: the reference could not be taken (${e.message}); the usual mode`)
    }
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job }
}

// -- development tasks of the lead developer (Claude): type «code»

const codeToday = (id) => state.dailyCode?.[today()]?.[id] ?? 0
const codeAgents = () => AGENTS.filter((a) => a.delegation?.includes('code') && typeof a.code === 'function')
const slotOf = (a) => a?.slot ?? a?.id
/** Could this helper take a task now, as far as the hub knows without asking it: signed in, not resting, under its day cap. */
const codeCanTake = (a) => Boolean(a) && a.canRun?.() !== false && !holdOf(a.id) && codeToday(a.id) < (DAILY_CODE[a.id] ?? 40)
const codeFreeNow = (a) => codeCanTake(a) && !running.has(a.id) && !toolRunning.has(slotOf(a)) && ![...running.keys()].some((id) => slotOf(byId(id)) === slotOf(a))

/**
 * The development task this helper takes now, if any: the oldest that has it in its order and that it has not tried. A task
 * whose better helper (earlier in its order) is free right now is left to that one — the same pump gives it there.
 */
function codeJobFor(a) {
  if (!a.delegation?.includes('code') || !codeCanTake(a)) return null
  return nextQueued(state.jobs, (j) => {
    if (j.type !== 'code' || j.status !== 'queued' || j.agent) return false
    if (!j.order.includes(a.id) || j.tried.some((t) => t.agent === a.id)) return false
    const better = j.order.slice(0, j.order.indexOf(a.id)).filter((id) => !j.tried.some((t) => t.agent === id)).map(byId)
    return !better.some((b) => b && codeFreeNow(b))
  }) ?? null
}

function codePrompt(job, files, agent) {
  const review = job.by === 'jarvis'
    ? 'Проведи только аудит проекта JARVIS по предоставленному снимку. Не меняй файлы и не запускай команды проекта. Ответь по-русски. Начни первую строку ответа с «Кратко: » и в этой строке дай итог в 1–3 предложениях для голосового сообщения владельцу, без ссылок и путей. Далее приведи полный отчёт с выводами, файлами и открытыми вопросами.'
    : ''
  const before = job.tried.slice(0, -1)
  const handover = before.length
    ? `\nANOTHER HELPER STARTED THIS TASK AND STOPPED (${before.map((t) => `${t.agent}: ${t.result ?? 'stopped'}`).join('; ')}).\n` +
      'The files may already hold its partial changes. Check their current state and continue from there; do not redo what is done.\n' +
      (job.partial ? `Its notes:\n${job.partial.slice(-4000)}\n` : '')
    : ''
  // a local model gets the material before this (agents/ollama.mjs) and the task itself last, in the task's language
  if (agent?.local) {
    const ru = /[а-яё]/i.test(job.task)
    return [
      review,
      job.task,
      handover,
      job.outFile ? (ru ? `Весь ответ будет сохранён как файл ${job.outFile}: пиши только его содержимое.` : `Your whole answer will be saved as the file ${job.outFile}: write only its content.`) : '',
    ].filter(Boolean).join('\n\n')
  }
  return [
    review || 'You are a helper engineer on a team led by Claude, the lead developer. Claude gave you one task and only the files it needs.',
    'Rules:',
    '- Work only inside the current directory (a copy of the files). Do not look for or change anything outside it.',
    '- Keep changes minimal and in the existing style. Do not reformat, rename or restructure what the task does not need.',
    '- No package installs, no network downloads, no git commits.',
    job.readOnly ? '- READ-ONLY task: change no files.' : '- Edit the files in place; create new files only if the task needs them.',
    ...(review ? [] : [
      job.verify ? `- Verify with: ${job.verify}` : '- If a test or check can be run here, run it.',
      '- Finish with a short report in English, at most 20 lines: what you changed (file names), how you verified it and the result, what is left open or uncertain. Do not paste whole files.',
    ]),
    handover,
    `Kind of task: ${job.kind}`,
    `Files given (${files.length}): ${files.slice(0, 200).join(', ')}${files.length > 200 ? ', …' : ''}`,
    '',
    'TASK:',
    job.task,
  ].join('\n')
}

/** One helper's run of a development task; on a limit or a failure, the task goes to the next helper that has not tried it. */
async function runCode(job) {
  const agent = byId(job.agent)
  const it = job.items[0]
  const slot = running.get(job.agent)
  const dir = join(DATA, 'jobs', job.id)
  const work = join(dir, 'work')
  let files = []
  try {
    files = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).files.map((f) => f.path)
  } catch {}
  it.status = 'running'
  save()
  const res = await agent.code({ prompt: codePrompt(job, files, agent), work, last: join(dir, `last-${agent.id}.txt`), readOnly: job.readOnly, outFile: job.outFile }, localRunContext(job, slot))
  const attempt = job.tried.at(-1)
  Object.assign(attempt, { seconds: res.seconds ?? null, result: res.ok ? 'done' : res.kind, ...(res.ok ? {} : { error: res.error }) })
  if (running.get(job.agent)?.cancelled) {
    it.status = 'cancelled'
    job.status = 'cancelled'
    return
  }
  // what a helper did counts against its day, done or not
  state.dailyCode = { [today()]: { ...(state.dailyCode?.[today()] ?? {}), [agent.id]: codeToday(agent.id) + 1 } }
  if (res.ok) {
    if (state.agents[agent.id]?.lastLimit) state.agents[agent.id] = { hold: null }
    writeAnswer(dir, res.text ?? '')
    Object.assign(it, { status: 'done', seconds: res.seconds, usage: res.usage, text: res.text })
    job.status = 'done'
    job.doneBy = agent.id
    job.note = null
    return
  }
  // what it wrote before it stopped goes with the task: the next helper continues, it does not start over
  if (res.text) job.partial = `${job.partial ? `${job.partial}\n\n` : ''}[${agent.id}] ${res.text}`.slice(-8000)
  // a limit rests it; a refused sign-in or Google refusing the account waits for the owner — asking again would change nothing
  if (['limit', 'unauthorized', 'ineligible', 'down'].includes(res.kind)) state.agents[agent.id] = { hold: holdFor(agent.id, res) }
  const next = job.order.map(byId).find((b) => b && !job.tried.some((t) => t.agent === b.id) && codeCanTake(b))
  if (next) {
    job.status = 'queued'
    job.agent = null
    it.status = 'queued'
    job.note = `${res.error} Задача передана: ${next.title}.`
    log(`job ${job.id}: ${agent.id} stopped (${res.kind}); handed to ${next.id}`)
    return
  }
  it.status = 'failed'
  it.error = res.error
  job.status = res.kind === 'limit' ? 'limit' : 'failed'
  job.note = `${res.error} Других доступных помощников нет: задачу выполняет Claude.`
}

/** A code task with its files staged in team-in/<inbox>/ (work/, manifest.json, task.md). */
function createCodeJob(body, by = 'claude', queue = {}) {
  const kind = typeof body.kind === 'string' ? body.kind : 'code'
  if (!kindOrder(kind)) return { error: `Вид задачи: ${Object.keys(CODE_KINDS).join(', ')}.`, code: 400 }
  if (typeof body.inbox !== 'string' || !/^[0-9a-f]{24}$/.test(body.inbox)) return { error: 'Нужна папка задачи (inbox).', code: 400 }
  const inbox = join(TEAM_IN, body.inbox)
  let task = ''
  let manifest
  try {
    task = readFileSync(join(inbox, 'task.md'), 'utf8').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim()
    manifest = JSON.parse(readFileSync(join(inbox, 'manifest.json'), 'utf8'))
    if (!statSync(join(inbox, 'work')).isDirectory()) throw new Error('no work')
  } catch {
    return { error: 'Папка задачи не найдена или неполна.', code: 400 }
  }
  if (task.length < 10) return { error: 'Нужен текст задачи.', code: 400 }
  if (task.length > CODE_TASK_MAX) return { error: `Задача длиннее ${CODE_TASK_MAX} знаков.`, code: 422 }
  const known = codeAgents().map((a) => a.id)
  const asked = Array.isArray(body.only) ? body.only.filter((id) => known.includes(id)) : null
  if (asked && !asked.length) return { error: 'Нет таких помощников.', code: 400 }
  let order = kindOrder(kind).filter((id) => known.includes(id) && (!asked || asked.includes(id)))
  if (typeof body.prefer === 'string' && order.includes(body.prefer)) order = [body.prefer, ...order.filter((id) => id !== body.prefer)]
  // Qwen (local 3B) only for simple work Claude chose it for (owner TZ 06.12.2026): explicitly named, a simple kind,
  // no code changes — and never as a fallback for anything else, sensitive work included.
  const qwenChosen = body.prefer === 'qwen' || (asked?.includes('qwen') ?? false)
  const qwenSimple = ['analyze', 'docs', 'text', 'research'].includes(kind) && (body.readOnly === true || ['docs', 'text'].includes(kind))
  if (!qwenChosen || !qwenSimple) order = order.filter((id) => id !== 'qwen')
  if (!order.length) return { error: 'Нет помощника, которому можно поручить эту задачу.', code: 400 }
  const views = order.map((id) => ({ id, canTake: codeCanTake(byId(id)), hold: holdOf(id), today: codeToday(id), cap: DAILY_CODE[id] ?? 40, signedIn: byId(id).canRun?.() !== false }))
  if (!views.some((v) => v.canTake)) return { error: 'Нет доступного помощника: все на лимите, без входа или исчерпали дневной предел. Задачу выполняет Claude.', code: 503, helpers: views }
  if (state.jobs.filter((j) => j.type === 'code' && (j.status === 'queued' || j.status === 'running')).length >= CODE_ACTIVE_MAX)
    return { error: `Уже ${CODE_ACTIVE_MAX} задач разработки в работе.`, code: 429 }
  const id = `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`
  const dir = join(DATA, 'jobs', id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  renameSync(join(inbox, 'work'), join(dir, 'work'))
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 })
  writeFileSync(join(dir, 'task.md'), task, { mode: 0o600 })
  rmSync(inbox, { recursive: true, force: true })
  const verify = typeof body.verify === 'string' ? body.verify.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300) : ''
  const outFile = typeof body.out === 'string' && /^[\w.\/-]{1,120}$/.test(body.out) && !body.out.split('/').includes('..') && !body.out.startsWith('/') ? body.out : null
  if (body.out !== undefined && !outFile) return { error: 'Имя файла результата: относительный путь из букв, цифр, . _ - /.', code: 400 }
  const job = {
    id,
    agent: null,
    type: 'code',
    kind,
    readOnly: body.readOnly === true,
    ...(verify ? { verify } : {}),
    ...(outFile ? { outFile } : {}),
    theme: task.slice(0, 300),
    task,
    order,
    tried: [],
    count: 1,
    status: 'queued',
    by,
    ...(by === 'jarvis' ? { notify: true } : {}),
    createdAt: now(),
    items: [{ n: 1, status: 'queued' }],
  }
  Object.assign(job, queueFields({ ...job, ...queue }), queue)
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job, helpers: views }
}

const send = (res, code, body, type = 'application/json') => {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(data)
}

// The socket is shared with the helpers. A caller name must be backed by a credential.
const registry = loadClients(process.env.HUB_CLIENTS || './config-agents/clients.json')
const legacyScopes = new Map([
  ['bridge', ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'agents:resume', 'workflows', 'notices', 'view']],
  ['claude', ['jobs:read', 'jobs:create', 'jobs:code', 'jobs:cancel', 'view']],
  ['courier', ['deliveries', 'reference:write']],
])
const legacyEnabled = process.env.HUB_LEGACY_TOKEN !== '0'
const legacyWarnings = new Map()
const CALLER_HASH_FILE = process.env.HUB_CALLER_HASH || join(HERE, 'caller-token.sha256')
const callerHash = (() => {
  if (!legacyEnabled) return null
  try {
    const hex = readFileSync(CALLER_HASH_FILE, 'utf8').trim()
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null
  } catch { return null }
})()

function clientOf(req, recheck = false) {
  const id = req.headers['x-jarvis-client']
  if (id === undefined) return undefined
  const key = req.headers['x-jarvis-key']
  const token = req.headers['x-jarvis-hub-token']
  if (key === undefined && callerHash && legacyScopes.has(id) && typeof token === 'string'
      && timingSafeEqual(createHash('sha256').update(token).digest(), callerHash)) {
    const at = Date.now()
    if (at - (legacyWarnings.get(id) ?? -Infinity) >= 600_000) {
      legacyWarnings.set(id, at)
      console.warn(`[hub] legacy caller token used by ${id}`)
    }
    return { id, scopes: legacyScopes.get(id) }
  }
  const result = registry.authenticate({ id, key, recheck })
  return result.ok ? result.client : null
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://hub')
    const path = url.pathname
    if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true })
    const deny = () => send(res, 403, { error: 'Нет доступа.' })
    // The old Dot gateway authenticates with its own bearer, only on the MCP route.
    const namedLegacyDot = path === '/mcp' && legacyEnabled && req.headers['x-jarvis-client'] === 'dot'
      && req.headers['x-jarvis-key'] === undefined && dot?.acceptsLegacy(req)
    const caller = namedLegacyDot ? undefined : clientOf(req)
    const client = caller?.id
    if (caller === null) return send(res, 403, { error: 'Нет доступа.' })
    if (path === '/mcp' && dot) {
      const actsForDot = client === 'dot-gateway' && hasScope(caller, 'mcp:dot') && caller.actFor?.includes('dot')
      if (!actsForDot && (caller !== undefined || !legacyEnabled)) return send(res, 403, { error: 'Нет доступа.' })
      return await dot.handle(req, res, send,
        (id) => state.jobs.find((job) => job.id === id), () => running.get('dot')?.cancelled, actsForDot,
        actsForDot ? () => {
          const current = clientOf(req, true)
          return hasScope(current, 'mcp:dot') && current.actFor?.includes('dot')
        } : undefined)
    }
    if (!client || client === 'dot-gateway') return deny()
    const mutating = req.method === 'POST'
    // A page of another site cannot add this header without our allowing it: the cross-site cases fail here.
    if ((mutating || req.method === 'DELETE') && req.headers.origin && req.headers.origin !== 'https://jarvis.example.invalid') return deny()
    const can = (scope) => hasScope(caller, scope)
    const canReadJobs = can('view') || can('jobs:read')
    const visible = (job) => client === 'chatgpt-gateway' ? job.by === client
      : client !== 'bridge' || job.by !== 'claude'
    const visibleNotice = job => visible(job) || (client === 'bridge' && job.agent === 'chatgpt' && job.notify)
    const findVisibleJob = (id) => state.jobs.find((job) => job.id === id && visible(job))
    const recheck = (scope) => hasScope(clientOf(req, true), scope)
    const checkEmptyAction = async (scope) => {
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 4096) {
          send(res, 413, { error: 'Слишком длинный запрос.' })
          return false
        }
      }
      if (recheck(scope)) return true
      deny()
      return false
    }

    const inboxAction = /^\/api\/inbox\/(j-\d{8}-[0-9a-f]{6})\/(claim|result)$/.exec(path)
    if ((req.method === 'GET' && path === '/api/inbox') || (mutating && inboxAction)) {
      if (client !== 'chatgpt-gateway' || !can('inbox')) return deny()
      if (!inboxAction) {
        const at = now()
        let changed = false
        const jobs = []
        for (const job of state.jobs) {
          if (job.agent !== 'chatgpt') continue
          if (refreshInboxJob(job, at)) changed = true
          if (job.status === 'queued') {
            const { id, task, createdAt, deadlineAt } = job
            jobs.push({ id, task, createdAt, deadlineAt })
          }
        }
        if (changed) save()
        return send(res, 200, { jobs })
      }
      const [, id, action] = inboxAction
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > (action === 'claim' ? 4096 : 300_000))
          return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(chunk)
      }
      if (!recheck('inbox')) return deny()
      const unavailable = () => send(res, 404, { error: 'Нет такой задачи.' })
      const job = state.jobs.find(j => j.id === id && j.agent === 'chatgpt')
      if (!job) return unavailable()
      const at = now()
      if (refreshInboxJob(job, at)) save()
      let body
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch {}
      const invalid = () => send(res, 400, { error: 'Некорректный запрос.' })
      if (action === 'claim') {
        if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).length) return invalid()
        if (job.status !== 'queued') return send(res, 200, { claimed: false })
        const claim = randomBytes(32).toString('hex')
        Object.assign(job, { inboxClaim: claim, status: 'running', startedAt: at, acceptedAt: at, attempts: job.attempts + 1 })
        saveClaim(job)
        return send(res, 200, { claimed: true, claim, task: job.task })
      }
      if (typeof body?.claim !== 'string' || body.claim !== job.inboxClaim) return unavailable()
      const { outcome, report, proposals } = body
      if (!['done', 'failed'].includes(outcome) || typeof report !== 'string' || !report.length
          || [...report].length > 40000 || (proposals !== undefined && !validProposals(proposals))) return invalid()
      const receipt = createHash('sha256').update(JSON.stringify([outcome, report, proposals?.map(p =>
        Object.fromEntries(Object.entries(p).sort(([a], [b]) => a.localeCompare(b))))])).digest('hex')
      if (job.inboxReceipt === receipt) {
        save()
        return send(res, 200, { accepted: true })
      }
      if (job.status !== 'running') return send(res, 409, { error: 'Задача уже закончена.' })
      const dir = join(DATA, 'jobs', id)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeAnswer(dir, report)
      Object.assign(job, { inboxReceipt: receipt, status: outcome, finishedAt: at,
        note: outcome === 'failed' ? 'ChatGPT сообщил об ошибке.' : null })
      if (proposals !== undefined) job.proposals = proposals
      Object.assign(job.items[0], { status: outcome, text: report, summary: summaryOf(report), error: job.note })
      save()
      return send(res, 200, { accepted: true })
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html'))
      return can('view') ? send(res, 200, readFileSync(join(HERE, 'ui.html')), 'text/html; charset=utf-8') : deny()
    if (req.method === 'GET' && path === '/api/agents')
      return can('view') ? send(res, 200, { agents: await Promise.all(AGENTS.map(agentView)) }) : deny()
    if (req.method === 'GET' && path === '/api/auth/failures') {
      if (!can('view') || (client !== 'claude' && client !== 'bridge')) return deny()
      return send(res, 200, { failures: registry.failures() })
    }
    if (path.startsWith('/api/workflows')) {
      if (client !== 'bridge' || !hasScope(caller, 'workflows')) return send(res, 403, { error: 'Нет доступа.' })
      if (req.method === 'GET' && path === '/api/workflows/connector-diagnostics') {
        return send(res, 200, byId('gpt')?.connectorDiagnostics() ?? { stage: 'no-adapter' })
      }
      if (req.method === 'GET' && path === '/api/workflows/voice-inventory') {
        const tools = AGENTS.flatMap(agent => (agent.discoveredTools?.() ?? [])
          .filter(tool => ['allowed', 'confirmation-required'].includes(tool.permission))
          .map(({ id, app, effect, permission, aliases }) => ({ id, agent: agent.id, app, effect, permission, aliases })))
        const byApp = Object.values(tools.reduce((groups, tool) => {
          const key = tool.app ?? tool.agent
          const group = groups[key] ??= { app: key, actions: [], read: 0 }
          if (tool.effect === 'read') group.read++
          else if (group.actions.length < 24) group.actions.push(tool)
          return groups
        }, Object.create(null))).slice(0, 30)
        const jobs = state.jobs.filter(j => visible(j) && j.workflow && (j.status === 'queued' || j.status === 'waiting-confirmation'))
          .slice(0, 5).map(j => {
            const { id, status, waitingForTool, step, tool, effect } = workflows.inspect(j.id)
            return { id, status, waitingForTool, step, tool, effect }
          })
        return send(res, 200, { byApp, jobs })
      }
      const route = /^\/api\/workflows\/(j-\d{8}-[0-9a-f]{6})\/route$/.exec(path)
      if (req.method === 'GET' && route) {
        const job = findVisibleJob(route[1]) && workflows.inspect(route[1])
        return job ? send(res, 200, job) : send(res, 404, { error: 'Нет такого поручения.' })
      }
      if (req.method === 'GET' && path === '/api/workflows/tools') {
        const query = (url.searchParams.get('q') ?? '').toLowerCase().slice(0, 100)
        const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset')) || 0)
        const agents = await workflowInventory()
        agents.unshift({ id: 'jarvis', status: 'ready', underCap: true, busy: false, queued: 0, tools: [composeTool] })
        const tools = agents.flatMap(({ id, status, underCap, busy, queued, tools }) => tools.map(
          ({ id: tool, description, schema, app, auth, effect, permission, aliases }) => ({
            agent: id, status, underCap, busy, queued, tool, description: description.slice(0, 350),
            app, auth, effect, permission, aliases,
            ...(query && JSON.stringify(schema ?? {}).length < 6000 ? { schema } : {}),
          }))).filter(t => !query || [t.tool, t.app, t.description].some(v => v?.toLowerCase().includes(query)))
        return send(res, 200, { tools: tools.slice(offset, offset + 15), next: offset + 15 < tools.length ? offset + 15 : null })
      }
      const preview = /^\/api\/workflows\/(j-\d{8}-[0-9a-f]{6})\/preview$/.exec(path)
      if (req.method === 'GET' && preview) {
        const message = findVisibleJob(preview[1]) && workflows.preview(preview[1])
        return message ? send(res, 200, message) : send(res, 404, { error: 'Нет письма, ожидающего подтверждения.' })
      }
      if (!mutating) return send(res, 404, { error: 'Нет такого пути.' })
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        // a new letter may carry its files (base64, at most 10 MB of files); every other workflow request stays small
        if (size > (path === '/api/workflows' ? 15 * 1024 * 1024 : 65536)) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(chunk)
      }
      if (!recheck('workflows')) return deny()
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
        if (path === '/api/workflows/resume') {
          if (!can('agents:resume') || !recheck('agents:resume')) return deny()
          const job = findVisibleJob(body.id) && workflows.resume(body.id)
          return job ? send(res, 200, job) : send(res, 404, { error: 'Нет такого поручения.' })
        }
        if (path === '/api/workflows/voice-offer') {
          const offer = workflows.voiceOffer(body.renew === true, body.effect, typeof body.subject === 'string' ? body.subject : undefined)
          return send(res, offer.id ? 200 : 409, offer)
        }
        if (path === '/api/workflows/voice-decision') {
          const result = workflows.voiceDecision(body)
          if (result.id) setImmediate(workflows.tick)
          return send(res, result.id ? 200 : 409, result)
        }
        if (path === '/api/workflows/send-pending') {
          const heard = typeof body.id === 'string' && typeof body.token === 'string' ? { id: body.id, token: body.token } : null
          // A half binding (id without token or the reverse) is refused, never read as «no binding» (codex audit).
          if (!heard && (body.id !== undefined || body.token !== undefined)) return send(res, 409, { reason: 'changed' })
          const result = workflows.sendPending(typeof body.subject === 'string' ? body.subject : undefined, heard)
          if (result.id) setImmediate(workflows.tick)
          return send(res, result.id ? 200 : 409, result)
        }
        if (path !== '/api/workflows') return send(res, 404, { error: 'Нет такого пути.' })
        const count = state.jobs.length
        const job = workflows.create(body.task, body.steps, { sendNow: body.sendNow === true })
        const existing = state.jobs.length === count
        setImmediate(workflows.tick)
        return send(res, existing ? 200 : 201, { ...publicJob(job), existing })
      } catch (error) {
        return send(res, 400, { error: error.message })
      }
    }
    if (req.method === 'GET' && path === '/api/jobs') {
      if (!canReadJobs) return deny()
      const limit = Math.min(Number(url.searchParams.get('limit')) || 30, 100)
      // ?pending=announce: JARVIS's jobs that are over for good and not yet told (the bridge's notices)
      const seen = state.jobs.filter(visible)
      if (url.searchParams.get('pending') === 'announce' && !can('notices')) return deny()
      if (url.searchParams.get('pending') === 'announce') return send(res, 200, { jobs: state.jobs.filter((j) => visibleNotice(j) && j.notify && !j.announcedAt && (!busyJob(j) || j.workflowWait)).slice(0, limit).map(j => ({
        ...publicJob(j),
        ...(j.status === 'waiting-confirmation' && j.workflow?.confirmation
          ? { confirmation: { code: j.workflow.confirmation.code, effect: j.workflow.confirmation.effect,
            app: j.workflow.confirmation.app, ...(j.workflow.confirmation.mail ? {
              to: j.workflow.confirmation.args.to, subject: j.workflow.confirmation.args.subject,
            } : {}) } } : {}),
      })) })
      // ?active=1: what is waiting or under way now, oldest first, with the agent's state
      if (url.searchParams.get('active') === '1') return send(res, 200, { jobs: seen.filter(j => busyJob(j) || j.status === 'waiting-confirmation').map(publicJob) })
      return send(res, 200, { jobs: seen.slice(-limit).reverse().map(publicJob) })
    }
    const told = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})(-a[0-9]{6}|-w[0-7])?\/announced$/.exec(path)
    if (told && mutating) {
      if (!can('notices')) return deny()
      if (!await checkEmptyAction('notices')) return
      const j = state.jobs.find(job => job.id === told[1] && visibleNotice(job))
      if (!j) return send(res, 404, { error: 'Нет такой задачи.' })
      const suffix = j.status === 'waiting-confirmation' ? `-a${j.workflow.confirmation.code}` : j.workflowWait ? `-w${j.workflow.next}` : undefined
      if (told[2] !== suffix) return send(res, 409, { error: 'Уведомление уже изменилось.' })
      if (j.announcedAt) return send(res, 409, { error: 'Уже сообщено.', announcedAt: j.announcedAt })
      if (busyJob(j) && !j.workflowWait) return send(res, 409, { error: 'Задача ещё не закончена.' })
      j.announcedAt = now()
      save()
      log(`job ${j.id}: told to the owner`)
      return send(res, 200, { ok: true, announcedAt: j.announcedAt })
    }
    let m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})$/.exec(path)
    if (m && req.method === 'GET') {
      if (!canReadJobs) return deny()
      const j = findVisibleJob(m[1])
      return j ? send(res, 200, { ...publicJob(j), ...(client === 'bridge' && j.status === 'done' && j.proposals !== undefined ? { proposals: j.proposals } : {}) }) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/wait$/.exec(path)
    if (m && req.method === 'GET') {
      if (!canReadJobs) return deny()
      const id = m[1]
      const secs = Math.min(Math.max(Number(url.searchParams.get('seconds')) || 20, 1), 30)
      const end = Date.now() + secs * 1000
      let j = findVisibleJob(id)
      // a queue job is over when its pictures are made AND the queue has answered for each of them
      const busy = busyJob
      while (j && busy(j) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 1000))
        j = findVisibleJob(id)
      }
      return j ? send(res, 200, { ...publicJob(j), timedOut: busy(j) }) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    // -- the brand style reference: what the hub holds; only the courier sets or removes it (a copy of the panel's)
    if (req.method === 'GET' && path === '/api/reference') {
      if (!can('view') && !can('reference:write')) return deny()
      const m = refMeta()
      return send(res, 200, { reference: m ? { sha256: m.sha256, type: m.type, bytes: m.bytes, at: m.at } : null })
    }
    if ((req.method === 'POST' || req.method === 'DELETE') && path === '/api/reference' && (client !== 'courier' || !hasScope(caller, 'reference:write'))) return send(res, 403, { error: 'Референс задаётся только в панели Юг-Трансфера.' })
    if (req.method === 'DELETE' && path === '/api/reference') {
      if (!await checkEmptyAction('reference:write')) return
      rmSync(REF_META, { force: true })
      if (existsSync(REF_DIR)) for (const f of readdirSync(REF_DIR)) if (/^current\./.test(f)) rmSync(join(REF_DIR, f), { force: true })
      log('reference removed')
      return send(res, 200, { ok: true })
    }
    if (req.method === 'POST' && path === '/api/reference') {
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim()
      const want = String(req.headers['x-reference-sha256'] ?? '')
      if (!REF_TYPES[type] || !/^[0-9a-f]{64}$/.test(want)) return send(res, 400, { error: 'Нужна фотография JPG, PNG или WebP и её sha256.' })
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > REF_MAX) return send(res, 413, { error: 'Референс больше 10 МБ.' })
        parts.push(c)
      }
      if (!recheck('reference:write')) return deny()
      const buf = Buffer.concat(parts)
      if (createHash('sha256').update(buf).digest('hex') !== want) return send(res, 400, { error: 'Файл пришёл не целиком.' })
      mkdirSync(REF_DIR, { recursive: true, mode: 0o700 })
      const ext = REF_TYPES[type]
      const tmp = join(REF_DIR, `.${process.pid}.part`)
      writeFileSync(tmp, buf, { mode: 0o600 })
      renameSync(tmp, join(REF_DIR, `current.${ext}`))
      for (const f of readdirSync(REF_DIR)) if (/^current\./.test(f) && f !== `current.${ext}`) rmSync(join(REF_DIR, f), { force: true })
      writeFileSync(`${REF_META}.tmp`, JSON.stringify({ sha256: want, type, bytes: buf.length, at: now() }), { mode: 0o600 })
      renameSync(`${REF_META}.tmp`, REF_META)
      log(`reference set: ${type}, ${buf.length} bytes, ${want.slice(0, 12)}`)
      return send(res, 200, { ok: true })
    }
    // -- the courier: what is to be taken to the queue, and what the queue answered
    if (req.method === 'GET' && path === '/api/deliveries') {
      if (!can('deliveries')) return deny()
      const items = []
      for (const j of state.jobs) {
        if (!visible(j) || !j.target || j.status === 'cancelled') continue
        for (const i of j.items) {
          if (!awaitingQueue(j, i)) continue
          if (i.queue?.state === 'retry' && Date.parse(i.queue.nextAt ?? 0) > Date.now()) continue
          items.push({ jobId: j.id, n: i.n, target: j.target, caption: j.caption ?? '', attempts: i.queue?.attempts ?? 0, file: `/jobs/${j.id}/${i.n}.jpg` })
        }
      }
      return send(res, 200, { items })
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/items\/(\d{1,2})\/queue$/.exec(path)
    if (m && mutating) {
      if (client !== 'courier' || !can('deliveries')) return deny()
      const j = findVisibleJob(m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      if (!j?.target || j.status === 'cancelled' || !it?.jpg || it.status !== 'done') return send(res, 404, { error: 'Нет такой картинки для очереди.' })
      if (QUEUE_FINAL.has(it.queue?.state)) return send(res, 409, { error: 'Ответ очереди по этой картинке уже записан.', queue: it.queue })
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 4096) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(c)
      }
      if (!recheck('deliveries')) return deny()
      if (QUEUE_FINAL.has(it.queue?.state)) return send(res, 409, { error: 'Ответ очереди по этой картинке уже записан.', queue: it.queue })
      if (!awaitingQueue(j, it)) return send(res, 404, { error: 'Нет такой картинки для очереди.' })
      let b
      try {
        b = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch {
        return send(res, 400, { error: 'Нужен JSON.' })
      }
      if (!QUEUE_STATES.has(b?.state)) return send(res, 400, { error: 'Состояние: added, duplicate, failed, skipped или retry.' })
      const attempts = (it.queue?.attempts ?? 0) + 1
      it.queue = {
        state: b.state,
        attempts,
        at: now(),
        ...(typeof b.queueId === 'string' && /^[0-9a-f]{32}$/.test(b.queueId) ? { queueId: b.queueId } : {}),
        ...(typeof b.error === 'string' && b.error ? { error: b.error.slice(0, 300) } : {}),
        ...(b.state === 'retry' ? { nextAt: new Date(Date.now() + Math.min(Math.max(Number(b.retryInMs) || 60_000, 10_000), 3_600_000)).toISOString() } : {}),
      }
      save()
      log(`job ${j.id} picture ${it.n}: queue ${it.queue.state}${it.queue.queueId ? ` ${it.queue.queueId}` : ''}`)
      return send(res, 200, { ok: true, queue: it.queue })
    }
    m = /^\/jobs\/(j-\d{8}-[0-9a-f]{6})\/(\d{1,2})\.jpg$/.exec(path)
    if (m && req.method === 'GET') {
      if (!can('view') && !can('deliveries')) return deny()
      const j = findVisibleJob(m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      const f = join(DATA, 'jobs', m[1], `${m[2]}.jpg`)
      if (!it?.jpg || (!can('view') && !awaitingQueue(j, it)) || !existsSync(f)) return send(res, 404, { error: 'Нет файла.' })
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': statSync(f).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      return createReadStream(f).pipe(res)
    }
    if (req.method === 'POST' && path === '/api/jobs') {
      const gateway = client === 'chatgpt-gateway'
      if (gateway ? !can('jobs:research') : !can('jobs:create') && !can('jobs:code')) return deny()
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 32768) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(c)
      }
      let body
      try {
        body = JSON.parse(Buffer.concat(parts).toString('utf8'))
      } catch {
        return send(res, 400, { error: 'Нужен JSON.' })
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Нужен JSON.' })
      const requestFields = () => {
        if (body.requestKey !== undefined && (typeof body.requestKey !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(body.requestKey))) return null
        if (body.project !== undefined && !['tech', 'helpers', 'jarvis', 'yug-transfer'].includes(body.project)) return null
        if (body.priority !== undefined && (!Number.isInteger(body.priority) || body.priority < 0 || body.priority > 2)) return null
        if (body.deadlineAt !== undefined && (typeof body.deadlineAt !== 'string' || !Number.isFinite(Date.parse(body.deadlineAt)))) return null
        return {
          ...(body.project !== undefined ? { project: body.project } : {}),
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          ...(body.deadlineAt !== undefined ? { deadlineAt: new Date(body.deadlineAt).toISOString() } : {}),
          ...(body.requestKey !== undefined ? { requestKey: body.requestKey, requestClient: client } : {}),
        }
      }
      const invalidFields = () => send(res, 400, { error: 'Некорректные поля задачи: project, priority, deadlineAt или requestKey.' })
      if (gateway) {
        if (body.type !== 'text' || !['standard', 'deep'].includes(body.research) || !publicForDot(body.task)
            || Object.keys(body).some(key => !['type', 'research', 'task', 'requestKey'].includes(key))) return deny()
        if (!recheck('jobs:research')) return deny()
        const queue = requestFields()
        if (!queue) return invalidFields()
        const existing = () => findRequestJob(state.jobs, client, body.requestKey)
        const atCap = () => state.jobs.filter(j => j.by === client && j.createdAt.slice(0, 10) === now().slice(0, 10)).length >= 20
        const capped = () => send(res, 429, { error: 'Дневной предел 20 задач исчерпан.' })
        let job = existing()
        if (job) return send(res, 200, publicJob(job))
        if (atCap()) return capped()
        const route = selectTool(await workflowInventory('research.public'), { tool: 'research.public', effect: 'read' })[0]
        if (!recheck('jobs:research')) return deny()
        job = existing()
        if (job) return send(res, 200, publicJob(job))
        if (atCap()) return capped()
        if (!route) return send(res, 503, { error: 'Сейчас нет доступного исполнителя исследования.' })
        const selected = byId(route.agent.id)
        const r = createTextJob(selected, { task: body.task, by: client, research: selected.callbackJobs === true, queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
      }
      if (body.agent === 'chatgpt') {
        if (!['bridge', 'claude'].includes(client) || !can('jobs:create') || !recheck('jobs:create')) return deny()
        if (body.type !== 'text' || body.research !== undefined) return send(res, 400, { error: 'Нужна текстовая задача.' })
        const queue = requestFields()
        if (!queue) return invalidFields()
        delete queue.deadlineAt
        const existing = findRequestJob(state.jobs, client, body.requestKey)
        if (existing) return send(res, 200, publicJob(existing))
        const r = createTextJob(byId('chatgpt'), { task: body.task, by: client === 'bridge' ? 'jarvis' : client, notify: body.notify, queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
      }
      const directCode = (client === 'claude' || client === 'bridge') && can('jobs:code')
        && !req.headers['x-forwarded-for'] && !req.headers.origin
        && (client !== 'bridge' || !('x-forwarded-for' in req.headers || 'origin' in req.headers))
      const repeat = () => {
        const job = findRequestJob(state.jobs, client, body.requestKey)
        if (!job) return false
        if (job.type === 'code' ? directCode && recheck('jobs:code') : can('jobs:create') && recheck('jobs:create'))
          send(res, 200, publicJob(job))
        else deny()
        return true
      }
      // Code tasks come straight to the socket from Claude or the authenticated bridge.
      if (body?.type === 'code') {
        if (!directCode || !recheck('jobs:code')) return deny()
        const queue = requestFields()
        if (!queue) return invalidFields()
        if (repeat()) return
        let r
        if (client === 'bridge') {
          const { project, priority, deadlineAt, requestKey, ...reviewBody } = body
          const review = validateBridgeCodeBody(reviewBody)
          if (!review.ok) return send(res, review.code, { error: review.error })
          let inbox
          try {
            inbox = buildReviewInbox({ root: REVIEW_ROOT, teamIn: TEAM_IN, task: review.task })
          } catch (error) {
            if (error instanceof ReviewSnapshotError) return send(res, 422, { error: error.message })
            console.error('[hub] review snapshot failed:', error.message)
            return send(res, 500, { error: 'Не удалось подготовить снимок проекта JARVIS.' })
          }
          try {
            r = createCodeJob({ type: 'code', kind: review.kind, readOnly: true, inbox }, 'jarvis', queue)
          } finally {
            rmSync(join(TEAM_IN, inbox), { recursive: true, force: true })
          }
        } else {
          r = createCodeJob(body, 'claude', queue)
        }
        return r.error ? send(res, r.code, { error: r.error, ...(r.helpers ? { helpers: r.helpers } : {}) }) : send(res, 201, { ...publicJob(r.job), helpers: r.helpers })
      }
      if (!can('jobs:create') || !recheck('jobs:create')) return deny()
      const queue = requestFields()
      if (!queue) return invalidFields()
      if (repeat()) return
      const fromJarvis = client === 'bridge'
      const memory = fromJarvis ? {
        memoryRefs: body.memoryRefs, memoryPack: body.memoryPack,
        backupMemoryRefs: body.backupMemoryRefs, backupMemoryPack: body.backupMemoryPack,
      } : {}
      const namedAgent = body?.agent ? byId(body.agent) : null
      if (namedAgent?.delegation?.includes('research')) return send(res, 403, { error: 'Исполнитель выбирается автоматически.' })
      if (body?.research !== undefined) {
        if (!fromJarvis || body.type !== 'text' || body.agent !== undefined
            || !['standard', 'deep', 'monitoring'].includes(body.research))
          return send(res, 400, { error: 'Некорректное исследовательское задание.' })
        const route = selectTool(await workflowInventory('research.public'), { tool: 'research.public', effect: 'read' })[0]
        if (!recheck('jobs:create')) return deny()
        if (repeat()) return
        if (!route) return send(res, 503, { error: 'Сейчас нет доступного исполнителя исследования.' })
        const selected = byId(route.agent.id)
        const r = createTextJob(selected, { task: body.task, by: 'jarvis', notify: body.notify === true, research: selected.callbackJobs === true, ...memory, memoryAudience: 'dot', queue })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
      }
      const target = namedAgent ?? (!body.agent ? byId('codex') : null)
      let initialBackup = null
      let initialFailure = null
      if ((fromJarvis && target?.delegation?.length) || (body.type === 'text' && target?.id === 'gpt')) {
        const view = await agentView(target)
        const unavailable = !view.routable && ['down', 'unknown', 'unauthorized'].includes(view.status) && !view.hold
        const candidate = { type: 'text', agent: target.id, task: body.task }
        if (body.type === 'text' && (unavailable || view.hold || !view.underCap)) {
          initialFailure = view.hold?.kind ?? (!view.underCap ? 'limit' : view.status)
          initialBackup = await availableTextBackup(candidate)
        }
        if (!recheck('jobs:create')) return deny()
        if (repeat()) return
        if (fromJarvis && unavailable && !initialBackup && !(initialFailure && dotBackupDenied(candidate)))
          return send(res, 503, { error: 'Выбранный исполнитель сейчас недоступен.' })
      }
      const r = createJob({ agent: body.agent, type: body.type ?? 'images', theme: body.theme, count: body.count ?? 1, target: body.target ?? null, scenes: body.scenes ?? null, caption: body.caption ?? null, task: body.task ?? null, notify: fromJarvis && body.notify === true, by: fromJarvis ? 'jarvis' : client === 'ui' ? 'owner-ui' : client, ...memory, queue, initialBackup, initialFailure })
      return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/cancel$/.exec(path)
    if (m && mutating) {
      if (!can('jobs:cancel')) return deny()
      if (!await checkEmptyAction('jobs:cancel')) return
      const j = findVisibleJob(m[1])
      if (!j || (client !== 'ui' && client !== 'bridge' && j.by !== client)) return send(res, 404, { error: 'Нет такой задачи.' })
      if (refreshInboxJob(j, now())) save()
      if (j.workflow) return workflows.cancel(j.id) ? send(res, 200, publicJob(j))
        : send(res, 409, { error: 'Поручение завершено или отправка уже началась.' })
      if (j.status === 'queued' || (j.agent === 'chatgpt' && j.status === 'running')) {
        delete j.inboxClaim
        j.status = 'cancelled'
        j.finishedAt = now()
        for (const i of j.items) i.status = 'cancelled'
        save()
      } else if (j.status === 'running') {
        const r = running.get(j.agent)
        if (r) {
          r.cancelled = true
          r.child?.kill('SIGTERM')
        }
      } else return send(res, 409, { error: 'Задача уже закончена.' })
      return send(res, 200, publicJob(j))
    }
    m = /^\/api\/agents\/([a-z0-9-]+)\/clear$/.exec(path)
    if (m && mutating) {
      if (!can('agents:resume')) return deny()
      if (!await checkEmptyAction('agents:resume')) return
      if (!byId(m[1])) return send(res, 404, { error: 'Нет такого агента.' })
      delete state.agents[m[1]]
      save()
      log(`hold of ${m[1]} cleared by the owner`)
      setImmediate(pump)
      return send(res, 200, { ok: true })
    }
    send(res, 404, { error: 'Нет такого пути.' })
  } catch (e) {
    console.error('[hub] request failed:', e?.message)
    send(res, 500, { error: 'Внутренняя ошибка.' })
  }
})

rmSync(SOCKET, { force: true })
server.listen(SOCKET, () => {
  chmodSync(SOCKET, 0o660)
  try {
    if (process.env.HUB_SOCKET_GROUP) chownSync(SOCKET, process.getuid(), Number(process.env.HUB_SOCKET_GROUP))
  } catch (e) {
    console.error('[hub] socket group:', e.message)
  }
  log(`listening on ${SOCKET}; agents: ${AGENTS.map((a) => a.id).join(', ')}`)
  setImmediate(pump)
  // a helper whose limit rest is over takes its waiting tasks again without anyone asking
  setInterval(pump, 60_000).unref()
  setInterval(workflows.tick, 2000).unref()
  setImmediate(workflows.tick)
})
const stop = () => {
  for (const r of running.values()) r.child?.kill('SIGTERM')
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 3000)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
