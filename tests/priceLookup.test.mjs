import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openKnowledge } from '../bridge/knowledge.mjs'
import { createMemory } from '../bridge/memory.mjs'
import { answerQuery } from '../bridge/memoryQuery.mjs'

/**
 * Live check 07.12.2026: «сколько стоит минивэн: сто двадцать километров по Крыму и восемьдесят по новым территориям»
 * was answered from the base in 0.1 s with the whole tariff grid, not worked out. A distance in the question is a sum
 * for the model; a question about the rate itself is still told from the base word for word.
 */
let dir, kb, mem
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jarvis-price-'))
  kb = openKnowledge({ dir })
  mem = createMemory(kb)
  const r = kb.add({ kind: 'fact', project: 'shared', topic: 'цены', question: 'Цены: Тарифы по регионам',
    answer: "Тарифы компании, рублей за километр, в порядке стандарт, комфорт, минивэн, бизнес. Россия: тридцать два, сорок три, шестьдесят три, восемьдесят. Крым: сорок пять, пятьдесят пять, девяносто, девяносто. Новые территории, то есть Херсонская и Запорожская области, Луганская и Донецкая Народные Республики: восемьдесят, девяносто пять, сто десять, сто шестьдесят. Беларусь: тридцать шесть, сорок пять, шестьдесят два, восемьдесят. Абхазия: восемьдесят, девяносто пять, сто двадцать, сто сорок. Грузия: сорок, пятьдесят два, шестьдесят пять, восемьдесят пять. Маршрут через несколько регионов считается по участкам: километры каждого участка умножаются на тариф его региона в выбранном классе, суммы складываются. Если километраж участков неизвестен, его нужно уточнить, а не угадывать.", provenance: 'extracted', source: 'voice:dictated' })
  kb.confirm(r.id)
})
afterEach(() => { try { kb.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) })

test('a question with a distance is worked out by the model, not read from the base', () => {
  for (const q of [
    'Джарвис, сколько стоит минивэн: сто двадцать километров по Крыму и восемьдесят по новым территориям?',
    'Сколько стоит 300 км по Беларуси на комфорте?',
    'Сколько стоит минивэн, сто двадцать километров по Крыму?',
    'Какая стоимость 150 километров по Крыму?',
    'Сколько стоит минивэн, двести км по Крыму?',
    'Сколько стоит минивэн, двадцать один километр по Крыму?',
    'Сколько стоит минивэн 200км по Крыму?',
  ]) assert.equal(answerQuery({ kb, mem }, q), null, q)
})

test('a question about the rate itself is still told from the base', () => {
  for (const q of ['Сколько стоит минивэн за километр?', 'Какие тарифы за километр в Крыму?', 'Сколько стоит минивэн за км?',
    'Сколько стоит минивэн по Крыму?', 'Сколько стоит комфорт по Беларуси?', 'Сколько стоит минивэн по новым территориям?']) {
    const a = answerQuery({ kb, mem }, q)
    assert.equal(a?.type, 'lookup', q)
    assert.match(a.answer, /Крым: сорок пять, пятьдесят пять, девяносто, девяносто/, q)
  }
})
