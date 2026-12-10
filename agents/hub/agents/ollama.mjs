/**
 * Agent adapter: local models served by Ollama (no sign-in or API key).
 * It takes development tasks from the lead developer (Claude) and sees only the prompt and the files sent with it.
 * All local models share one CPU slot. The hub can stop a task by closing its request.
 */
import { request } from 'node:http'
import { lstat, mkdir, open, readdir, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { neutralizeRuleMarkers } from '../hubRules.mjs'
import { SIMPLE_CATEGORIES } from '../registry.mjs'

const SYSTEM = 'You are a helper on a team led by Claude. You have no tools: only the material below. Use everything the material holds and nothing else; copy names and numbers exactly. If something asked is not in the material, say so in one sentence. Answer in the language of the task. Be concise and structured.'
/** Small models follow instructions in the task's own language better (checked with qwen2.5:3b on a Russian document). */
const SYSTEM_RU = 'Ты помощник в команде разработчиков, которой руководит Claude. У тебя нет инструментов: только материалы ниже. Пиши по-русски, опирайся только на материалы и используй всё, что в них есть; названия и числа переписывай точно. Если чего-то из задачи в материалах нет, скажи об этом одной фразой.'
const cyrillic = (t) => /[а-яё]/i.test(t)
const round = (n) => Math.round(n * 10) / 10

/** The text files in the job's copy, with their relative paths. */
async function* files(work, dir = '') {
  const entries = await readdir(join(work, dir), { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      yield* files(work, path)
    } else if (entry.isFile()) {
      yield path
    }
  }
}

/** Read enough bytes to fill the remaining prompt and check the first 8 KiB for NUL. */
async function fileText(path, room) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const { size } = await file.stat()
    const bytes = Buffer.alloc(Math.min(size, Math.max(8192, room * 4 + 4)))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const content = bytes.subarray(0, offset)
    if (content.subarray(0, 8192).includes(0)) return null
    return content.toString('utf8')
  } finally {
    await file.close()
  }
}

/** The material first, the task last: small models keep to what they read last. */
async function userMessage(task, maxChars) {
  const ru = cyrillic(task.prompt)
  const tail = `${ru ? '\n\nЗАДАЧА (выполни её по материалам выше):\n' : '\n\nTASK (do it from the material above):\n'}${task.prompt}`
  maxChars -= tail.length
  let message = ru ? 'МАТЕРИАЛЫ:' : 'MATERIAL:'
  let omitted = 0
  let truncated = false
  for await (const path of files(task.work)) {
    const name = task.instructions ? neutralizeRuleMarkers(path) : path
    const header = `\n\n===== FILE: ${name} =====\n`
    const room = maxChars - message.length - header.length
    const content = await fileText(join(task.work, path), truncated ? 0 : Math.max(0, room))
    if (content === null) continue
    if (truncated || room < 0) {
      truncated = true
      omitted++
      continue
    }
    const excerpt = content.slice(0, room)
    message += header + (task.instructions ? neutralizeRuleMarkers(excerpt) : excerpt)
    truncated = content.length > room
  }
  return `${truncated ? `${message}\n\n[… files truncated: ${omitted} more not shown]` : message}${tail}`
}

/** Write inside the job's copy, without following symlinks in the output path. */
async function writeAnswer(work, outFile, answer) {
  const parts = outFile.split('/').filter((part) => part && part !== '.')
  if (!parts.length || /\/$/.test(outFile)) return false
  const name = parts.pop()
  let dir = work
  for (const part of parts) {
    dir = join(dir, part)
    await mkdir(dir).catch((e) => { if (e.code !== 'EEXIST') throw e })
    if (!(await lstat(dir)).isDirectory()) return false
  }
  const file = await open(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW)
  try {
    await writeFile(file, answer)
  } finally {
    await file.close()
  }
  return true
}

/** A deadline for the whole HTTP request, including reading the response. */
function ollamaRequest(url, limitMs, payload, onChild, onOutput) {
  return new Promise((resolve, reject) => {
    const req = request(url, payload ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    } : {}, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk; onOutput?.() })
      res.on('error', fail)
      res.on('end', () => {
        clearTimeout(timer)
        resolve({ status: res.statusCode, body })
      })
    })
    const timer = setTimeout(() => {
      const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
      req.destroy(error)
      fail(error)
    }, limitMs)
    function fail(error) {
      clearTimeout(timer)
      reject(error)
    }
    req.on('error', fail)
    try {
      onChild?.({ kill: () => req.destroy(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })) })
      req.end(payload)
    } catch (e) {
      req.destroy(e)
    }
  })
}

export function ollamaAgent({
  id, title, model, lead, backup, dailyCap = 300, numCtx = 8192, numPredict = 3072, numThread = 3, timeoutMin = 20,
  think = true, inputMaxChars = 18000, url = process.env.OLLAMA_URL || 'http://127.0.0.1:11434',
}) {
  const base = url.replace(/\/+$/, '')
  return {
    id,
    title,
    role: 'executor',
    slot: 'ollama',
    capabilities: ['text'],
    delegation: ['code'],
    registryMetadata: {
      type: 'local-http', categories: SIMPLE_CATEGORIES.filter(kind => lead?.includes?.(kind) || backup?.includes?.(kind)),
      security: ['simple-read', 'document-output', ...(id === 'qwen' ? ['explicit-selection'] : [])],
      unit: 'code-attempts', perDay: Number.isSafeInteger(dailyCap) && dailyCap >= 0 ? dailyCap : null,
    },
    local: true,
    model,
    canRun: () => true,
    async status() {
      let available = false
      let installed = false
      try {
        const { body } = await ollamaRequest(`${base}/api/tags`, 3000)
        available = true
        const tags = JSON.parse(body)
        installed = Array.isArray(tags?.models) && tags.models.some((tag) => tag?.name === model || tag?.model === model)
      } catch {}
      return { available, loggedIn: true, model, installed, auth: 'local', apiKey: false }
    },
    /**
     * @param {{prompt: string, work: string, readOnly?: boolean, outFile?: string, timeoutMs?: number}} task
     * @returns {Promise<{ok: true, seconds: number, usage: any, text: string} | {ok: false, kind: string, error: string}>}
     */
    async code(task, ctx = {}) {
      const started = Date.now()
      const limitMs = task.timeoutMs ?? timeoutMin * 60000
      try {
        const system = [cyrillic(task.prompt) ? SYSTEM_RU : SYSTEM, task.instructions].filter(Boolean).join('\n\n')
        const content = await userMessage(task, inputMaxChars)
        // Budget one token per UTF-8 byte and leave room for the model's chat template.
        if (Buffer.byteLength(system) + Buffer.byteLength(content) + 256 >= numCtx)
          return { ok: false, kind: 'failed', error: `Ollama: правила и задача не помещаются в контекст (num_ctx=${numCtx}).` }
        const payload = JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, { role: 'user', content }],
          stream: false,
          think,
          keep_alive: '10m',
          options: { num_ctx: numCtx, num_predict: numPredict, num_thread: numThread, temperature: 0.3 },
        })
        const { status, body } = await ollamaRequest(`${base}/api/chat`, limitMs, payload, ctx.onChild?.bind(ctx), ctx.onOutput?.bind(ctx))
        let result
        try {
          result = JSON.parse(body)
        } catch {}
        if (status < 200 || status >= 300 || !result || result.error) {
          if (status === 404 || /not found/i.test(body)) {
            return { ok: false, kind: 'failed', error: `Модель ${model} не установлена в Ollama.` }
          }
          if (/requires more system memory|out of memory/i.test(body)) {
            return { ok: false, kind: 'failed', error: 'Ollama: модели не хватает памяти сервера.' }
          }
          return { ok: false, kind: 'failed', error: `Ollama: HTTP ${status}. ${body.trim().slice(0, 300)}` }
        }
        let text = typeof result?.message?.content === 'string'
          ? result.message.content.trim().replace(/^<think>[\s\S]*?<\/think>/i, '').trim()
            // a whole answer wrapped in one code fence (```markdown … ```) is its content
            .replace(/^```[\w-]*\n([\s\S]*?)\n```$/, '$1').trim()
          : ''
        if (!text) return { ok: false, kind: 'failed', error: 'Модель вернула пустой ответ.' }
        const { outFile } = task
        // A local model writes a document, never code: only .md/.txt results (owner TZ 07.12.2026 §8, codex audit).
        if (task.readOnly !== true && typeof outFile === 'string' && /^[\w./-]{1,120}\.(?:md|txt)$/.test(outFile)
          && !outFile.includes('..') && !isAbsolute(outFile) && await writeAnswer(task.work, outFile, text)) {
          text += `\n(written to ${outFile})`
        }
        const usage = {
          promptTokens: result.prompt_eval_count,
          outputTokens: result.eval_count,
          tokensPerSecond: result.eval_duration > 0 ? round(result.eval_count / (result.eval_duration / 1e9)) : 0,
          loadSeconds: round((result.load_duration ?? 0) / 1e9),
        }
        return { ok: true, seconds: round((Date.now() - started) / 1000), usage, text }
      } catch (e) {
        if (e.code === 'ETIMEDOUT') {
          return { ok: false, kind: 'timeout', error: `Ollama не уложился в ${Math.round(limitMs / 60000)} мин, задача остановлена.` }
        }
        if (['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'].includes(e.code)) {
          return { ok: false, kind: 'down', error: 'Ollama не отвечает (служба ollama).' }
        }
        return { ok: false, kind: 'failed', error: `Ollama: ${e.message}` }
      }
    },
  }
}
