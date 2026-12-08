import { loadSource, sourceBetween } from './serverSource.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
const source = sourceBetween('const BASE_PROMPT =', '/**\n * The Scribe (recognition) key')
const systemPromptFor = (LANG, MEMORY = false) => loadSource(source, 'SYSTEM_PROMPT', { LANG, MEMORY })

/**
 * Hashes pin the active assembled prompt for both languages and both memory settings.
 */
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

const RU = { sha256: '35d5a62bfd24188b3838a7dbf92c863a96d8118793fb735da7391a9f7aeabecf', length: 20163 }
const EN = { sha256: '950d8cc5796d40f5d27515f07346900a4122ea4fdfb1331b842219db2f1ebfa5', length: 16583 }

test('the Russian prompt is byte for byte the pinned one', () => {
  const p = systemPromptFor('ru')
  assert.equal(p.length, RU.length)
  assert.equal(sha256(p), RU.sha256)
})

test('the English prompt is byte for byte the active pinned one', () => {
  const p = systemPromptFor('en')
  assert.equal(p.length, EN.length)
  assert.equal(sha256(p), EN.sha256)
})

test('language: Russian only for "ru"; anything else is the English prompt, as before', () => {
  assert.equal(sha256(systemPromptFor('ru')), RU.sha256)
  for (const lang of ['en', 'RU', 'de', '', undefined]) assert.equal(sha256(systemPromptFor(lang)), EN.sha256, String(lang))
  // The Russian one is the English one with a head and a tail around it.
  const ru = systemPromptFor('ru')
  const en = systemPromptFor('en')
  assert.ok(ru.includes(en))
  assert.ok(ru.indexOf(en) > 0 && ru.indexOf(en) + en.length < ru.length)
})

test('server.mjs builds SYSTEM_PROMPT from LANG once, and uses it where it did', () => {
  const server = readFileSync(new URL('../bridge/server.mjs', import.meta.url), 'utf8').replace(/\r/g, '')
  assert.match(server, /^const SYSTEM_PROMPT =\n  LANG === 'ru'/m)
  assert.equal(server.match(/\bSYSTEM_PROMPT\b/g)?.length, 3)
  assert.match(server, /system: SYSTEM_PROMPT \+ note,/)
  assert.match(server, /systemPrompt: SYSTEM_PROMPT \+ \(AGENTS_HUB/)
})

test('memory policy follows the active installation in both languages', () => {
  for (const lang of ['ru', 'en']) {
    assert.match(systemPromptFor(lang), /Long-term memory is off/)
    assert.doesNotMatch(systemPromptFor(lang, true), /Long-term memory is off/)
    const enabled = systemPromptFor(lang, true)
    assert.match(enabled, /A long-term memory is on in this installation/)
    assert.equal(sha256(enabled), {
      ru: '1cc825eb59371672e47598e51c0a87d4c236a54ea7d1d583c9777ef9526a99e1',
      en: 'dee4631d17cc6a28a87fa868c616ea145eb5d1c7d478e5eb3b55dbf146db03a2',
    }[lang])
  }
})
test('Russian prompt differentiates the assistant name and an unnamed project', () => {
  const ru = systemPromptFor('ru')
  assert.match(ru, /ИМЯ\. Тебя зовут «Юг-Трансфер» — так ты и представляешься\./)
  assert.match(ru, /«Мой проект», «проект» без названия — проект в папке, с которой работают\n  инструменты pc_\*, то есть сам этот голосовой помощник/)
})
