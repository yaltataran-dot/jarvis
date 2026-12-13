// The nine findings of the bridge audit (j-20261211-17e574), one test each.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { TWO_QUESTIONS, ambiguousAnswer, outboundRefusal } from '../bridge/ownerGuard.mjs'
import { createVoiceApproval } from '../bridge/voiceApproval.mjs'
import { createPlanVoice } from '../bridge/planVoice.mjs'
import { planIntent, runCode } from '../bridge/planSpeech.mjs'
import { agentsServer, createHubClient } from '../bridge/agentsHub.mjs'
import { createAgentNotices } from '../bridge/agentNotices.mjs'
import { settleMemoryDecision } from '../bridge/memoryOwner.mjs'
import { createPending } from '../bridge/memoryCapture.mjs'
import { createMemoryHttp } from '../bridge/memoryHttp.mjs'
import { loadSource, sourceBetween } from './serverSource.mjs'

const ROOT = new URL('..', import.meta.url).pathname
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
})

test('2: frames that are not objects do not end the bridge', async () => {
  const home = mkdtempSync(join(tmpdir(), 'audit-ws-'))
  const port = await freePort()
  const child = spawn(process.execPath, ['bridge/server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH, HOME: home, JARVIS_DEV_ACCESS: '1', JARVIS_BRIDGE_PORT: String(port), JARVIS_DRY_ASK: '1', JARVIS_RULES_MODE: 'off', JARVIS_KB: '0' } })
  try {
    await new Promise((resolve, reject) => {
      let out = ''
      const timer = setTimeout(() => reject(new Error(out)), 20_000)
      child.stdout.on('data', (d) => { out += d; if (/listening|ws:\/\//i.test(out)) { clearTimeout(timer); setTimeout(resolve, 300) } })
    })
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { origin: 'http://localhost:5173' } })
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject) })
    for (const frame of ['null', '1', '"a"', '[]', 'true', '{', '{"type":null}', '{"type":"ask","text":{}}']) ws.send(frame)
    const answered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer')), 8000)
      ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.type === 'done') { clearTimeout(timer); resolve(m) } })
    })
    ws.send(JSON.stringify({ type: 'ask', id: 'after', text: 'проверка' }))
    assert.equal((await answered).ask, 'after')
    assert.equal(child.exitCode, null)
    ws.close()
  } finally {
    child.kill()
    rmSync(home, { recursive: true, force: true })
  }
})

test('3: with a letter and a memory record both waiting, a bare yes does neither', async () => {
  const decided = []; const calls = []
  const voiceApproval = createVoiceApproval({ allowed: true, call: async (...a) => { calls.push(a); return { ok: true } } })
  voiceApproval.arm({ id: 'j-1', token: 't', reviewed: true, effect: 'send' })
  const savePending = createPending()
  const offer = () => savePending.offer({ action: 'confirm', type: 'memory-review', input: { target: 'knowledge', id: 45, decision: 'archive' } })
  offer()
  const source = sourceBetween("if (msg.type === 'ask' && typeof msg.text === 'string' && ownerVoice && savePending", "    if (msg.type === 'ask' && typeof msg.text === 'string' && ownerReview) {")
  const said = []
  const run = loadSource(`const send = (m) => said.push(m); let cleared = 0; const offerPresenter = { clear: () => { cleared++ } }
    const step = (msg) => { ${source}\n return 'passed' }`, 'step', { ownerVoice: true, savePending, voiceApproval, ambiguousAnswer, TWO_QUESTIONS, said, console: { log() {} } })
  run({ type: 'ask', id: '1', text: 'да' })
  assert.equal(said[0].delta, TWO_QUESTIONS)
  assert.equal(savePending.peek(), null)
  assert.equal(voiceApproval.hasOffer(), false)
  assert.equal(settleMemoryDecision({ decide: () => decided.push(1) }, savePending, 'да'), null)
  await voiceApproval.answer('accept')
  assert.deepEqual([decided, calls], [[], []])
  // one question only: the bare word still works
  offer()
  assert.equal(run({ type: 'ask', id: '2', text: 'да' }), 'passed')
  for (const t of ['да', 'Джарвис, да.', 'нет', 'подтверждаю', 'хорошо']) assert.equal(ambiguousAnswer(t), true, t)
  for (const t of ['отправляй письмо', 'подтверждаю запись', 'какая погода', 'запомни это']) assert.equal(ambiguousAnswer(t), false, t)
})

test('4: nothing the plan control says can start a plan when heard back', async () => {
  const said = []
  let lost = false
  const voice = createPlanVoice({ allowed: true, random: () => 47, call: async (method, path) => {
    if (path === '/api/plans/voice-offer') return { ok: true, body: { id: 'p1', token: 't', nodes: [{ goal: 'собрать отчёт' }] } }
    return lost ? { ok: false, status: 0 } : { ok: true, body: { graph: { id: 'g-1' } } }
  } })
  said.push((await voice.handle('озвучь план')).say)
  lost = true
  said.push((await voice.handle('запускай план 47')).say)
  said.push((await voice.handle('да')).say)
  for (const sentence of said) {
    const words = sentence.split(/\s+/)
    for (let a = 0; a < words.length; a++) for (let b = a + 1; b <= words.length; b++) {
      const heard = words.slice(a, b).join(' ').replace(/[«»]/g, '')
      assert.ok(!(planIntent(heard) === 'run' && runCode(heard) !== null), `runnable fragment: ${heard}`)
    }
  }
  lost = false
  assert.match((await voice.handle('запускай план 47')).say, /План запущен/)
})

const toolsOf = (server) => server.instance._registeredTools
const invoke = (server, name, args) => toolsOf(server)[name].handler(args, {})

test('1: without the owner no letter is sent and nothing is changed in his name', async () => {
  const calls = []
  const hub = { call: async (method, path, body) => { calls.push([method, path, body]); return { ok: true, body: { id: 'j-20261212-000001', status: 'queued' } } } }
  const mail = { task: 'письмо', steps: [{ id: 'a', tool: 'gmail.send_email', effect: 'send', args: { to: 'a@b.invalid', subject: 's', body: 'b' } }] }
  const other = agentsServer(hub, null, {})
  for (const [name, args] of [['agent_workflow', mail], ['agent_mail_preview', { jobId: 'j-20261212-000001' }], ['agent_cancel_job', { jobId: 'j-20261212-000001' }]]) {
    assert.equal((await invoke(other, name, args)).isError, true, name)
  }
  assert.equal(calls.length, 0)
  await invoke(agentsServer(hub, null, { owner: true }), 'agent_workflow', mail)
  assert.equal(calls[0][2].sendNow, true)
})

test('5: mail notices and their acknowledgement belong to the owner; codes stay out of the log', async () => {
  const lines = []; const told = []
  const hub = { call: async (method, path) => {
    if (path.startsWith('/api/jobs?pending')) return { ok: true, body: { jobs: [{ id: 'j-20261212-abcdef', workflow: true, status: 'queued', confirmation: { to: 'a@b.invalid', subject: 'тема', code: '93' } }] } }
    if (method === 'POST') told.push(path)
    return { ok: true, body: { graphs: [] } }
  } }
  const notices = createAgentNotices({ hub, log: (l) => lines.push(l) })
  const socket = () => ({ readyState: 1, frames: [], send(f) { this.frames.push(JSON.parse(f)) } })
  const owner = socket(), stranger = socket()
  notices.attach(owner, { owner: true }); notices.attach(stranger)
  await notices.look()
  assert.equal(owner.frames.length, 1)
  assert.equal(stranger.frames.length, 0)
  assert.equal(await notices.ack('j-20261212-abcdef-a93', stranger), null)
  assert.deepEqual(told, [])
  assert.doesNotMatch(lines.join('\n'), /-a93/)
})

test('6: a lost answer keeps the request key, a refusal drops it', async () => {
  for (const [answer, same] of [[{ ok: false, status: 0 }, true], [{ ok: false, status: 500 }, true], [{ ok: false, status: 400 }, false]]) {
    for (const [name, args] of [['agent_plan', { goal: 'подготовить отчёт по сайту', project: 'tech' }], ['agent_ask_chatgpt', { task: `проверить сайт ${answer.status}` }]]) {
      const keys = []
      const server = agentsServer({ call: async (m, p, body) => { keys.push(body?.requestKey); return answer } }, null, { owner: true })
      await invoke(server, name, args); await invoke(server, name, args)
      assert.equal(keys.length, 2, name)
      assert.equal(keys[0] === keys[1], same, `${name} ${answer.status}`)
    }
  }
})

test('7: a reply that trickles does not outlive the deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-hub-'))
  const socketPath = join(dir, 's')
  let timer
  const server = http.createServer((req, res) => { res.writeHead(200); timer = setInterval(() => res.write(' '), 50) })
  await new Promise((r) => server.listen(socketPath, r))
  const started = Date.now()
  const r = await createHubClient(socketPath, { key: 'x' }).call('GET', '/api/x', undefined, { timeoutMs: 400 })
  assert.equal(r.ok, false)
  assert.ok(Date.now() - started < 2000)
  clearInterval(timer); server.closeAllConnections(); server.close()
  rmSync(dir, { recursive: true, force: true })
})

test('8: a task with a phone number or a key does not leave the bridge', async () => {
  const calls = []
  const server = agentsServer({ call: async (...a) => { calls.push(a); return { ok: true, body: { id: 'j-20261212-000002', items: [] } } } }, null, { owner: true })
  for (const task of ['перезвонить клиенту +7 978 123-45-67', 'номер 89781234567 проверить', 'вот password=qwerty12345']) {
    assert.equal((await invoke(server, 'agent_ask_chatgpt', { task })).isError, true, task)
  }
  assert.equal((await invoke(server, 'agent_plan', { goal: 'позвонить +79781234567', project: 'tech' })).isError, true)
  assert.equal(calls.length, 0)
  for (const fine of ['заказы за 12.12.2026, сумма 125000 рублей', 'задание j-20261212-2063ad', 'коммит 7f2f8ed и 1712345 строк']) assert.equal(outboundRefusal(fine), null, fine)
})

test('9: a made-up actFor does not reach the log', async () => {
  const lines = []
  const handle = createMemoryHttp({ api: { search: () => ({ ok: false, status: 403, code: 'no' }) }, tokens: () => 'agent:x', log: (l) => lines.push(l) })
  const server = http.createServer((req, res) => handle(req, res))
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/memory/search', headers: { authorization: 'Bearer t', 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve) })
    req.on('error', reject)
    req.end(JSON.stringify({ actFor: 'Иванов Иван\n[memory-api] forged', q: 'x' }))
  })
  server.close()
  assert.doesNotMatch(lines.join('|'), /Иванов|forged/)
  assert.match(lines.join('|'), /\(invalid\)/)
})
