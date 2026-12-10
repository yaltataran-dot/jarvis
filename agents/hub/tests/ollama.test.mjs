import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import { ollamaAgent } from '../agents/ollama.mjs'

const model = 'deepseek-r1:7b'
const reply = {
  message: { content: '  <think>private reasoning\n</think>  The answer.  ', thinking: 'also private' },
  prompt_eval_count: 21,
  eval_count: 10,
  eval_duration: 3e9,
  load_duration: 1.24e9,
}

async function fixture(t, respond, config = {}) {
  const root = await mkdtemp(join('tests', 'ollama-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const work = join(root, 'work')
  await mkdir(work)
  let request
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: model }] }))
      return
    }
    let body = ''
    req.setEncoding('utf8')
    for await (const chunk of req) body += chunk
    request = { method: req.method, url: req.url, body: JSON.parse(body) }
    respond(res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const stop = () => new Promise((resolve) => {
    server.close(resolve)
    server.closeAllConnections()
  })
  t.after(stop)
  const agent = ollamaAgent({ id: 'deepseek', title: 'DeepSeek', model, url, ...config })
  return { agent, root, work, stop, request: () => request }
}

const success = (res) => res.end(JSON.stringify(reply))

test('inlines text files, skips binaries and excluded directories, and truncates with a count', async (t) => {
  const { agent, work, request } = await fixture(t, success, { inputMaxChars: 180 })
  for (const dir of ['a', '.git', 'node_modules']) await mkdir(join(work, dir))
  await writeFile(join(work, 'a', 'first.txt'), 'Nested text')
  await writeFile(join(work, 'b.txt'), 'x'.repeat(200))
  await writeFile(join(work, 'c.txt'), 'omitted text')
  await writeFile(join(work, 'd.bin'), Buffer.from([65, 0, 66]))
  await writeFile(join(work, '.git', 'config'), 'git text')
  await writeFile(join(work, 'node_modules', 'index.js'), 'dependency text')

  assert.deepEqual(await agent.status(), { available: true, loggedIn: true, model, installed: true, auth: 'local', apiKey: false })
  const result = await agent.code({ prompt: 'Task', work })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'The answer.')
  assert.deepEqual(result.usage, { promptTokens: 21, outputTokens: 10, tokensPerSecond: 3.3, loadSeconds: 1.2 })
  const { method, url, body } = request()
  assert.equal(method, 'POST')
  assert.equal(url, '/api/chat')
  const { messages, ...options } = body
  assert.deepEqual(options, {
    model, stream: true, think: true, keep_alive: '10m',
    options: { num_ctx: 8192, num_predict: 3072, num_thread: 3, temperature: 0.3 },
  })
  assert.equal(messages[0].role, 'system')
  assert.match(messages[0].content, /Claude/)
  // the material first, the task last
  const tail = '\n\nTASK (do it from the material above):\nTask'
  const prefix = 'MATERIAL:\n\n===== FILE: a/first.txt =====\nNested text\n\n===== FILE: b.txt =====\n'
  assert.deepEqual(messages[1], {
    role: 'user',
    content: prefix + 'x'.repeat(180 - tail.length - prefix.length) + '\n\n[… files truncated: 1 more not shown]' + tail,
  })
})

test('a Russian task gets Russian instructions; one code fence around the whole answer is taken off', async (t) => {
  const { agent, work, request } = await fixture(t, (res) => res.end(JSON.stringify({ ...reply, message: { content: '```markdown\n# Заголовок\nТекст\n```' } })))
  await writeFile(join(work, 'facts.md'), 'Факт')
  const result = await agent.code({ prompt: 'Напиши раздел', work, outFile: 'out.md' })
  assert.equal(result.ok, true)
  assert.equal(await readFile(join(work, 'out.md'), 'utf8'), '# Заголовок\nТекст')
  const { messages } = request().body
  assert.match(messages[0].content, /по-русски/)
  assert.ok(messages[1].content.startsWith('МАТЕРИАЛЫ:'))
  assert.ok(messages[1].content.endsWith('ЗАДАЧА (выполни её по материалам выше):\nНапиши раздел'))
})

test('writes a safe output file and respects unsafe paths and readOnly', async (t) => {
  const { agent, work, root } = await fixture(t, success)
  const task = { work, prompt: 'Task' }
  const written = await agent.code({ ...task, outFile: 'reports/result.txt' })
  assert.equal(written.text, 'The answer.\n(written to reports/result.txt)')
  assert.equal(await readFile(join(work, 'reports', 'result.txt'), 'utf8'), 'The answer.')
  const unsafe = await agent.code({ ...task, outFile: '../x' })
  assert.equal(unsafe.text, 'The answer.')
  await assert.rejects(readFile(join(root, 'x')), { code: 'ENOENT' })
  const readOnly = await agent.code({ ...task, outFile: 'read-only.txt', readOnly: true })
  assert.equal(readOnly.text, 'The answer.')
  await assert.rejects(readFile(join(work, 'read-only.txt')), { code: 'ENOENT' })
  // Qwen writes documents, never code (owner TZ 07.12.2026 §8)
  const code = await agent.code({ ...task, outFile: 'bridge/server.mjs' })
  assert.equal(code.text, 'The answer.')
  await assert.rejects(readFile(join(work, 'bridge', 'server.mjs')), { code: 'ENOENT' })
})

test('reports a down server', async (t) => {
  const { agent, work, stop } = await fixture(t, success)
  await stop()
  assert.deepEqual(await agent.status(), { available: false, loggedIn: true, model, installed: false, auth: 'local', apiKey: false })
  assert.deepEqual(await agent.code({ work, prompt: 'Task' }), {
    ok: false, kind: 'down', error: 'Ollama не отвечает (служба ollama).',
  })
})

test('reports a missing model by name', async (t) => {
  const { agent, work } = await fixture(t, (res) => {
    res.writeHead(404)
    res.end('missing')
  })
  assert.deepEqual(await agent.code({ work, prompt: 'Task' }), {
    ok: false, kind: 'failed', error: `Модель ${model} не установлена в Ollama.`,
  })
})

test('reports insufficient memory', async (t) => {
  const { agent, work } = await fixture(t, (res) => {
    res.writeHead(500)
    res.end(JSON.stringify({ error: 'model requires more system memory' }))
  })
  assert.deepEqual(await agent.code({ work, prompt: 'Task' }), {
    ok: false, kind: 'failed', error: 'Ollama: модели не хватает памяти сервера.',
  })
})

test('times out when the server never answers', async (t) => {
  const { agent, work, request } = await fixture(t, () => {})
  const result = await agent.code({ work, prompt: 'Task', timeoutMs: 300 })
  assert.equal(request()?.url, '/api/chat')
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'timeout')
})

const line = (o) => JSON.stringify(o) + '\n'

test('a streamed answer is joined into the text with its usage', async (t) => {
  const { agent, work } = await fixture(t, (res) => {
    res.write(line({ message: { role: 'assistant', content: 'При' } }))
    res.write(line({ message: { role: 'assistant', content: 'вет' } }))
    res.end(line({ done: true, message: { role: 'assistant', content: '' }, prompt_eval_count: 5, eval_count: 4, eval_duration: 2e9, load_duration: 1e9 }))
  })
  const result = await agent.code({ work, prompt: 'Task' })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'Привет')
  assert.equal(result.usage.outputTokens, 4)
})

test('a stalled stream reloads the model and the task is retried once', async (t) => {
  let chats = 0
  const urls = []
  const { agent, work } = await fixture(t, (res) => {
    urls.push(res.req.url)
    if (res.req.url === '/api/generate') return res.end('{}')
    if (++chats === 1) { res.write(line({ message: { role: 'assistant', content: 'за' } })); return } // then silence
    res.end(line({ done: true, message: { role: 'assistant', content: 'готово' } }))
  }, { stallSeconds: 0.3 })
  const result = await agent.code({ work, prompt: 'Task', timeoutMs: 20000 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'готово')
  assert.deepEqual(urls, ['/api/chat', '/api/generate', '/api/chat'])
})

test('two stalls in a row end as a timeout, not a wait for the whole limit', async (t) => {
  const started = Date.now()
  const { agent, work } = await fixture(t, (res) => {
    if (res.req.url === '/api/generate') return res.end('{}')
    res.write(line({ message: { role: 'assistant', content: 'x' } }))
  }, { stallSeconds: 0.3 })
  const result = await agent.code({ work, prompt: 'Task', timeoutMs: 60000 })
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'timeout')
  assert.ok(Date.now() - started < 8000)
})

test('a stream that ends without done is an error, not a short answer', async (t) => {
  const { agent, work } = await fixture(t, (res) => res.end(line({ done: false, message: { role: 'assistant', content: 'обрыв' } })))
  const result = await agent.code({ work, prompt: 'Task' })
  assert.equal(result.ok, false)
  assert.match(result.error, /оборван/)
})

test('a cancel that arrives while the model is reloaded is not retried', async (t) => {
  let chats = 0
  let killer
  const { agent, work } = await fixture(t, (res) => {
    if (res.req.url === '/api/generate') { setTimeout(() => { killer?.(); res.end('{}') }, 100); return }
    chats++
    res.write(line({ message: { role: 'assistant', content: 'x' } }))
  }, { stallSeconds: 0.3 })
  const result = await agent.code({ work, prompt: 'Task', timeoutMs: 20000 }, { onChild: (c) => { killer = c.kill } })
  assert.equal(result.ok, false)
  assert.equal(chats, 1)
})

test('a short-answer task caps the generation and discourages repeats', async (t) => {
  const { agent, work, request } = await fixture(t, (res) => res.end(line({ done: true, message: { role: 'assistant', content: 'ok' } })))
  await agent.code({ work, prompt: 'Task', maxTokens: 700 })
  assert.equal(request().body.options.num_predict, 700)
  assert.equal(request().body.options.repeat_penalty, 1.15)
  await agent.code({ work, prompt: 'Task' })
  assert.equal(request().body.options.repeat_penalty, undefined)
})
