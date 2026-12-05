/**
 * JARVIS agents hub: a queue of tasks for the helper agents (Codex now, others later), their states, and the results.
 *
 * - Listens on a unix socket only (no port). Caddy reaches it for https://jarvis.example.invalid/agents/ behind the site's password;
 *   the bridge reaches it as root. Nothing else on the machine can.
 * - One task runs per agent at a time; the queue is a file, so a restart loses nothing. A task that was running when the
 *   hub stopped becomes «interrupted» and is NOT started again by itself.
 * - It never retries. A limit or a refused sign-in stops the task and puts the agent on hold until the owner clears it.
 * - It publishes nothing and does not know the Instagram queue: it makes JPEG files and keeps them. A job made «for the Instagram
 *   queue» (target instagram-photo) only says so: the courier (agents/courier, a separate service without network)
 *   takes its finished pictures to the queue's own channel and writes back here what the queue answered (item.queue).
 */
import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, chownSync, closeSync, copyFileSync, fsyncSync, openSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, byId, registerAgent } from './agents/index.mjs'
import { composeTool, createWorkflows, selectTool } from './workflows.mjs'
import { createDot } from './agents/dot.mjs'
import { summaryOf, taskPrompt } from './agents/gpt.mjs'
import { DEFAULT_COPY, bannerPrompt, checkCopy, copyWords, guardCaption, guardTheme, imagePrompt, parseCopy } from './images.mjs'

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

// A job that was running when the hub stopped: say so, do not run it again.
for (const j of state.jobs) {
  if (j.status === 'running' && !j.workflow) {
    j.status = 'interrupted'
    j.finishedAt = now()
    j.note = 'Служба перезапускалась во время задачи; автоматически не повторяется.'
    for (const it of j.items) if (it.status === 'running' || it.status === 'queued') it.status = 'interrupted'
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
    ...(j.research ? { research: true } : {}),
    ...(j.workflow ? { workflow: true, ...(j.workflowWait ? { workflowWait: true, workflowStep: j.workflow.next } : {}) } : {}),
    theme: j.theme,
    count: j.count,
    target: j.target ?? null,
    reference: j.reference ? { sha256: j.reference.sha256 } : null,
    scenes: j.scenes ?? null,
    caption: j.caption ?? null,
    status: j.status,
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
    ...(j.type === 'text' ? { task: j.task, answer: j.items[0]?.text ?? null, summary: j.items[0]?.summary ?? null, tools: j.items[0]?.tools ?? [] } : {}),
    items: j.items.map((i) => ({ n: i.n, status: i.status, seconds: i.seconds ?? null, error: i.error ?? null, file: i.jpg ? `jobs/${j.id}/${i.n}.jpg` : null, width: i.width ?? null, height: i.height ?? null, bytes: i.bytes ?? null, queue: i.queue ?? null })),
  }
}

async function agentView(a) {
  const hold = state.agents[a.id]?.hold ?? null
  const st = await a.status().catch((e) => ({ error: e.message }))
  const r = running.get(a.id)
  const queued = state.jobs.filter((j) => j.agent === a.id && j.status === 'queued').length
  let status = 'ready'
  if (hold) status = hold.kind === 'unauthorized' ? 'unauthorized' : 'limited'
  else if (a.role === 'primary') status = st.state === 'connected' ? 'ready' : st.reachable === false || st.error ? 'down' : st.state ?? 'unknown'
  else if (st.loggedIn === false) status = 'unauthorized'
  else if (st.available === false || st.reachable === false || st.error) status = 'down'
  else if (r || toolRunning.has(a.slot ?? a.id)) status = 'busy'
  const delegation = a.role === 'executor' && typeof a.run === 'function' ? a.delegation ?? [] : []
  const underCap = (a.id !== 'gpt' || (state.dailyText?.[today()] ?? 0) < DAILY_TEXT)
    && (a.id !== 'codex' || (state.daily[today()] ?? 0) < DAILY_IMAGES)
  const routable = delegation.length > 0 && underCap && ['ready', 'busy'].includes(status)
  return { id: a.id, title: a.title, role: a.role, capabilities: a.capabilities, delegation, routable, underCap, status, hold, busy: status === 'busy', runningJob: r?.jobId ?? null, queued, detail: st, imagesToday: a.id === 'codex' ? (state.daily[today()] ?? 0) : undefined, dailyCap: a.id === 'codex' ? DAILY_IMAGES : undefined, ...(a.id === 'gpt' ? { tasksToday: state.dailyText?.[today()] ?? 0, tasksCap: DAILY_TEXT } : {}) }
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
    const res = await agent.run({ prompt, outPng: png, images: withRef ? [ref] : [] }, { onChild: (c) => (slot.child = c) })
    if (running.get(job.agent)?.cancelled) {
      it.status = 'cancelled'
      continue
    }
    if (!res.ok) {
      it.status = 'failed'
      it.error = res.error
      if (res.kind === 'limit' || res.kind === 'unauthorized') {
        state.agents[job.agent] = { hold: { kind: res.kind, reason: res.error, at: now() } }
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

/** A text task of GPT: one run, its answer kept in the job (and as answer.md beside it). */
async function runText(job) {
  const agent = byId(job.agent)
  const it = job.items[0]
  const slot = running.get(job.agent)
  if (agent.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) {
    it.status = 'skipped'
    job.status = 'limit'
    job.note = `Дневной предел JARVIS: ${DAILY_TEXT} заданий GPT.`
    return
  }
  it.status = 'running'
  save()
  const res = await agent.run(job.research ? { job } : { prompt: taskPrompt(job.task) }, { onChild: (c) => (slot.child = c) })
  if (running.get(job.agent)?.cancelled) {
    it.status = 'cancelled'
    job.status = 'cancelled'
    return
  }
  if (!res.ok) {
    it.status = 'failed'
    it.error = res.error
    if (res.receipt) job.dotReceipt = res.receipt
    if (res.kind === 'limit' || res.kind === 'unauthorized') {
      state.agents[job.agent] = { hold: { kind: res.kind, reason: res.error, at: now() } }
      job.status = res.kind === 'limit' ? 'limit' : 'unauthorized'
      job.note = `${res.error} Повторов не будет.`
    } else {
      job.status = 'failed'
      job.note = res.error
    }
    return
  }
  if (agent.id === 'gpt') state.dailyText = { [today()]: (state.dailyText?.[today()] ?? 0) + 1 }
  const dir = join(DATA, 'jobs', job.id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, 'answer.md'), res.text, { mode: 0o600 })
  if (res.receipt) job.dotReceipt = res.receipt
  Object.assign(it, { status: 'done', seconds: res.seconds, usage: res.usage, text: res.text, summary: summaryOf(res.text), tools: res.tools })
  job.status = 'done'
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
    for (const a of AGENTS) {
      if (!a.run || running.has(a.id) || toolRunning.has(a.slot ?? a.id)) continue
      // agents on one sign-in (Codex and GPT: one ChatGPT Plus) never run at the same time
      const slotOf = (x) => x?.slot ?? x?.id
      if ([...running.keys()].some((id) => slotOf(byId(id)) === slotOf(a))) continue
      if (state.agents[a.id]?.hold) continue
      const job = state.jobs.find((j) => j.agent === a.id && j.status === 'queued' && !j.workflow)
      if (!job) continue
      if (job.parent && (await agentView(a)).status !== 'ready') {
        job.status = 'failed'
        job.items[0].status = 'failed'
        job.note = 'Подключение исполнителя недоступно.'
        job.finishedAt = now()
        save()
        continue
      }
      if (job.status !== 'queued' || toolRunning.has(a.slot ?? a.id)) continue
      running.set(a.id, { jobId: job.id, child: null, cancelled: false })
      job.status = 'running'
      job.startedAt = now()
      save()
      log(`job ${job.id} started on ${a.id}: ${job.type === 'text' ? 'text task' : `${job.count} image(s)`}`)
      ;(job.type === 'text' ? runText(job) : runImages(job))
        .catch((e) => {
          job.status = 'failed'
          job.note = `Внутренняя ошибка: ${String(e?.message ?? e).slice(0, 200)}`
        })
        .finally(() => {
          job.finishedAt = now()
          running.delete(a.id)
          log(`job ${job.id} ${job.status}`)
          const recent = new Set(state.jobs.slice(-KEEP_JOBS))
          const children = new Set(state.jobs.map(j => j.workflow?.child).filter(Boolean))
          state.jobs = state.jobs.filter((j) => recent.has(j) || children.has(j.id)
            || (j.workflow && (j.status === 'queued' || j.status === 'waiting-confirmation' || (j.notify && !j.announcedAt))) || (j.research && (busyJob(j) || (j.notify && !j.announcedAt))))
          save()
          setImmediate(pump)
        })
    }
  } finally {
    pumping = false
  }
}

/** A text task for GPT: the owner's words, plain text, at most TASK_MAX characters. */
function createTextJob(a, { task, by, notify, research = false, parent }) {
  const t = typeof task === 'string' ? task.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim() : ''
  if (t.length < 3) return { error: 'Нужен текст задачи.', code: 400 }
  if (t.length > TASK_MAX) return { error: `Задача длиннее ${TASK_MAX} знаков.`, code: 422 }
  const hold = state.agents[a.id]?.hold
  if (hold) return { error: `${a.title} на паузе: ${hold.reason} Нужно снять паузу владельцу.`, code: 409 }
  if (a.id === 'gpt' && (state.dailyText?.[today()] ?? 0) >= DAILY_TEXT) return { error: `Дневной предел ${DAILY_TEXT} заданий GPT исчерпан.`, code: 429 }
  if (state.jobs.filter((j) => j.status === 'queued' || j.status === 'running').length >= 5) return { error: 'В очереди уже пять задач.', code: 429 }
  const job = {
    id: `j-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(3).toString('hex')}`,
    agent: a.id,
    type: 'text',
    ...(research ? { research: true } : {}),
    theme: t.slice(0, 300),
    task: t,
    count: 1,
    ...(notify === true ? { notify: true } : {}),
    status: 'queued',
    by,
    createdAt: now(),
    items: [{ n: 1, status: 'queued' }],
  }
  if (parent) {
    parent.workflow.child = job.id
    job.parent = parent.id
  }
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job }
}

function createJob({ agent, type, theme, count, by, target = null, scenes = null, caption = null, notify = false, task = null }) {
  const a = byId(agent || 'codex')
  if (!a || !a.run) return { error: 'Нет такого исполнителя.', code: 400 }
  if (type === 'text') return a.capabilities.includes('text') ? createTextJob(a, { task, by, notify }) : { error: 'Этот агент не выполняет текстовые задачи.', code: 400 }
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
  const hold = state.agents[a.id]?.hold
  if (hold) return { error: `${a.title} на паузе: ${hold.reason} Нужно снять паузу владельцу.`, code: 409 }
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
  state.jobs.push(job)
  save()
  setImmediate(pump)
  return { job }
}

const send = (res, code, body, type = 'application/json') => {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(data)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://hub')
    const path = url.pathname
    if (path === '/mcp' && dot) return await dot.handle(req, res, send,
      (id) => state.jobs.find((job) => job.id === id), () => running.get('dot')?.cancelled)
    const mutating = req.method === 'POST'
    // A page of another site cannot add this header without our allowing it: the cross-site cases fail here.
    if (mutating && !req.headers['x-jarvis-client']) return send(res, 403, { error: 'Нет доступа.' })
    if (mutating && req.headers.origin && req.headers.origin !== process.env.HUB_WEB_ORIGIN) return send(res, 403, { error: 'Нет доступа.' })

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) return send(res, 200, readFileSync(join(HERE, 'ui.html')), 'text/html; charset=utf-8')
    if (req.method === 'GET' && path === '/api/agents') return send(res, 200, { agents: await Promise.all(AGENTS.map(agentView)) })
    if (path.startsWith('/api/workflows')) {
      if (req.headers['x-jarvis-client'] !== 'bridge') return send(res, 403, { error: 'Нет доступа.' })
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
        const jobs = state.jobs.filter(j => j.workflow && (j.status === 'queued' || j.status === 'waiting-confirmation'))
          .slice(0, 5).map(j => {
            const { id, status, waitingForTool, step, tool, effect } = workflows.inspect(j.id)
            return { id, status, waitingForTool, step, tool, effect }
          })
        return send(res, 200, { byApp, jobs })
      }
      const route = /^\/api\/workflows\/(j-\d{8}-[0-9a-f]{6})\/route$/.exec(path)
      if (req.method === 'GET' && route) {
        const job = workflows.inspect(route[1])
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
        const message = workflows.preview(preview[1])
        return message ? send(res, 200, message) : send(res, 404, { error: 'Нет письма, ожидающего подтверждения.' })
      }
      if (!mutating) return send(res, 404, { error: 'Нет такого пути.' })
      const parts = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(chunk)
      }
      try {
        const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
        if (path === '/api/workflows/resume') {
          const job = workflows.resume(body.id)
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
        if (path !== '/api/workflows') return send(res, 404, { error: 'Нет такого пути.' })
        const count = state.jobs.length
        const job = workflows.create(body.task, body.steps)
        const existing = state.jobs.length === count
        setImmediate(workflows.tick)
        return send(res, existing ? 200 : 201, { ...publicJob(job), existing })
      } catch (error) {
        return send(res, 400, { error: error.message })
      }
    }
    if (req.method === 'GET' && path === '/api/jobs') {
      const limit = Math.min(Number(url.searchParams.get('limit')) || 30, 100)
      // ?pending=announce: JARVIS's jobs that are over for good and not yet told (the bridge's notices)
      if (url.searchParams.get('pending') === 'announce') return send(res, 200, { jobs: state.jobs.filter((j) => j.notify && !j.announcedAt && (!busyJob(j) || j.workflowWait)).slice(0, limit).map(j => ({
        ...publicJob(j),
        ...(j.status === 'waiting-confirmation' && req.headers['x-jarvis-client'] === 'bridge'
          ? { confirmation: { code: j.workflow.confirmation.code, effect: j.workflow.confirmation.effect,
            app: j.workflow.confirmation.app, ...(j.workflow.confirmation.mail ? {
              to: j.workflow.confirmation.args.to, subject: j.workflow.confirmation.args.subject,
            } : {}) } } : {}),
      })) })
      // ?active=1: what is waiting or under way now, oldest first, with the agent's state
      if (url.searchParams.get('active') === '1') return send(res, 200, { jobs: state.jobs.filter(j => busyJob(j) || j.status === 'waiting-confirmation').map(publicJob) })
      return send(res, 200, { jobs: state.jobs.slice(-limit).reverse().map(publicJob) })
    }
    const told = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})(-a[0-9]{6}|-w[0-7])?\/announced$/.exec(path)
    if (told && mutating) {
      if (req.headers['x-jarvis-client'] !== 'bridge') return send(res, 403, { error: 'Нет доступа.' })
      const j = state.jobs.find((x) => x.id === told[1])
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
      const j = state.jobs.find((x) => x.id === m[1])
      return j ? send(res, 200, publicJob(j)) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/wait$/.exec(path)
    if (m && req.method === 'GET') {
      const secs = Math.min(Math.max(Number(url.searchParams.get('seconds')) || 20, 1), 30)
      const end = Date.now() + secs * 1000
      let j = state.jobs.find((x) => x.id === m[1])
      // a queue job is over when its pictures are made AND the queue has answered for each of them
      const busy = busyJob
      while (j && busy(j) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 1000))
        j = state.jobs.find((x) => x.id === m[1])
      }
      return j ? send(res, 200, { ...publicJob(j), timedOut: busy(j) }) : send(res, 404, { error: 'Нет такой задачи.' })
    }
    // -- the brand style reference: what the hub holds; only the courier sets or removes it (a copy of the panel's)
    if (req.method === 'GET' && path === '/api/reference') {
      const m = refMeta()
      return send(res, 200, { reference: m ? { sha256: m.sha256, type: m.type, bytes: m.bytes, at: m.at } : null })
    }
    if ((req.method === 'POST' || req.method === 'DELETE') && path === '/api/reference' && req.headers['x-jarvis-client'] !== 'courier') return send(res, 403, { error: 'Референс задаётся только в панели Юг-Трансфера.' })
    if (req.method === 'DELETE' && path === '/api/reference') {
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
      const items = []
      for (const j of state.jobs) {
        if (!j.target || j.status === 'cancelled') continue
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
      if (req.headers['x-jarvis-client'] !== 'courier') return send(res, 403, { error: 'Нет доступа.' })
      const j = state.jobs.find((x) => x.id === m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      if (!j?.target || !it || it.status !== 'done') return send(res, 404, { error: 'Нет такой картинки для очереди.' })
      if (QUEUE_FINAL.has(it.queue?.state)) return send(res, 409, { error: 'Ответ очереди по этой картинке уже записан.', queue: it.queue })
      const parts = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 4096) return send(res, 413, { error: 'Слишком длинный запрос.' })
        parts.push(c)
      }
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
      const j = state.jobs.find((x) => x.id === m[1])
      const it = j?.items.find((x) => x.n === Number(m[2]))
      const f = join(DATA, 'jobs', m[1], `${m[2]}.jpg`)
      if (!it?.jpg || !existsSync(f)) return send(res, 404, { error: 'Нет файла.' })
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': statSync(f).size, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' })
      return createReadStream(f).pipe(res)
    }
    if (req.method === 'POST' && path === '/api/jobs') {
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
      const fromJarvis = req.headers['x-jarvis-client'] === 'bridge'
      const namedAgent = body?.agent ? byId(body.agent) : null
      if (namedAgent?.delegation?.includes('research')) return send(res, 403, { error: 'Исполнитель выбирается автоматически.' })
      if (body?.research !== undefined) {
        if (!fromJarvis || body.type !== 'text' || body.agent !== undefined
            || !['standard', 'deep', 'monitoring'].includes(body.research))
          return send(res, 400, { error: 'Некорректное исследовательское задание.' })
        const route = selectTool(await workflowInventory('research.public'), { tool: 'research.public', effect: 'read' })[0]
        if (!route) return send(res, 503, { error: 'Сейчас нет доступного исполнителя исследования.' })
        const selected = byId(route.agent.id)
        const r = createTextJob(selected, { task: body.task, by: 'jarvis', notify: body.notify === true, research: selected.callbackJobs === true })
        return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
      }
      const target = namedAgent ?? (!body.agent ? byId('codex') : null)
      if (fromJarvis && target?.delegation?.length) {
        const view = await agentView(target)
        if (!view.routable && ['down', 'unknown', 'unauthorized'].includes(view.status) && !view.hold)
          return send(res, 503, { error: 'Выбранный исполнитель сейчас недоступен.' })
      }
      const r = createJob({ agent: body.agent, type: body.type ?? 'images', theme: body.theme, count: body.count ?? 1, target: body.target ?? null, scenes: body.scenes ?? null, caption: body.caption ?? null, task: body.task ?? null, notify: fromJarvis && body.notify === true, by: fromJarvis ? 'jarvis' : 'owner-ui' })
      return r.error ? send(res, r.code, { error: r.error }) : send(res, 201, publicJob(r.job))
    }
    m = /^\/api\/jobs\/(j-\d{8}-[0-9a-f]{6})\/cancel$/.exec(path)
    if (m && mutating) {
      const j = state.jobs.find((x) => x.id === m[1])
      if (!j) return send(res, 404, { error: 'Нет такой задачи.' })
      if (j.workflow) return workflows.cancel(j.id) ? send(res, 200, publicJob(j))
        : send(res, 409, { error: 'Поручение завершено или отправка уже началась.' })
      if (j.status === 'queued') {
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
