// What Dot is actually sent when a job is handed to it (live 12.12.2026: its endpoint answered 400 to a null timestamp).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDot } from '../agents/dot.mjs'

test('the event sent to Dot carries a real time although the job has not started yet', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-dot-'))
  const receiver = join(data, 'receiver.sock')
  const events = []
  let stop
  const got = Promise.withResolvers()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (part) => { body += part })
    req.on('end', () => {
      events.push(JSON.parse(body))
      res.writeHead(200).end('{}')
      got.resolve()
    })
  })
  await new Promise((resolve) => server.listen(receiver, resolve))
  try {
    writeFileSync(join(data, 'dot-subscription.json'), JSON.stringify({ id: 'sub_' + 'a'.repeat(64), url: 'https://receiver.example.invalid/mcp-events', key: randomBytes(32).toString('base64'), expires: Date.now() + 600_000 }), { mode: 0o600 })
    const { agent } = createDot({ data, socket: join(data, 'dot.sock'), receiver, token: 'a'.repeat(64), timeout: 5000, claimTimeout: 5000 })
    // as the hub hands it over: a callback job gets its start time only when Dot claims it
    const done = agent.run({ job: { id: 'j-20261212-000001', type: 'text', task: 'x', startedAt: null, createdAt: new Date().toISOString() } }, { onChild: (child) => { stop = child.kill } })
    await Promise.race([got.promise, done.then((result) => assert.fail(`not delivered: ${result.error}`))])
    stop()
    await done
    assert.equal(typeof events[0].timestamp, 'string')
    assert.equal(new Date(events[0].timestamp).toISOString(), events[0].timestamp)
    assert.equal(events[0].eventId, 'evt_j-20261212-000001', 'the first delivery keeps its id')
  } finally {
    server.close()
    rmSync(data, { recursive: true, force: true })
  }
})

test('a retried job goes out as a new event, not as a repeat of the first', async () => {
  const data = mkdtempSync(join(tmpdir(), 'jarvis-dot-'))
  const receiver = join(data, 'receiver.sock')
  const events = []
  let stop
  const got = Promise.withResolvers()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (part) => { body += part })
    req.on('end', () => {
      events.push(JSON.parse(body))
      res.writeHead(200).end('{}')
      got.resolve()
    })
  })
  await new Promise((resolve) => server.listen(receiver, resolve))
  try {
    writeFileSync(join(data, 'dot-subscription.json'), JSON.stringify({ id: 'sub_' + 'a'.repeat(64), url: 'https://receiver.example.invalid/mcp-events', key: randomBytes(32).toString('base64'), expires: Date.now() + 600_000 }), { mode: 0o600 })
    const { agent } = createDot({ data, socket: join(data, 'dot.sock'), receiver, token: 'a'.repeat(64), timeout: 5000, claimTimeout: 5000 })
    // as the hub hands it over: a callback job gets its start time only when Dot claims it
    const done = agent.run({ job: { id: 'j-20261212-000001', type: 'text', task: 'x', startedAt: null, attempts: 1, lifecycle: { state: 'QUEUED', attempt: 1 }, createdAt: new Date().toISOString() } }, { onChild: (child) => { stop = child.kill } })
    await Promise.race([got.promise, done.then((result) => assert.fail(`not delivered: ${result.error}`))])
    stop()
    await done
    assert.equal(events[0].eventId, 'evt_j-20261212-000001_2')
  } finally {
    server.close()
    rmSync(data, { recursive: true, force: true })
  }
})
