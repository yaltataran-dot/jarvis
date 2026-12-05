import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { PROJECTS, normalizeCommand, parseCommand } from '../src/lib/intents.ts'
import { isOpenProject } from '../src/lib/projectOpen.ts'

const YUG = { intent: 'open-project', project: 'yug-transfer' }

test('the catalogue knows only what exists: one platform, one thing to ask of it', () => {
  assert.deepEqual(Object.keys(PROJECTS), ['yug-transfer'])
  assert.equal(PROJECTS['yug-transfer'].label, 'Юг-Трансфер')
})

test('several ways of saying it, one intent and one project', () => {
  for (const said of [
    'Джарвис, открой проект Юг-Трансфер',
    'Покажи проект Юг-Трансфер',
    'Запусти платформу Юг-Трансфер',
    'Открой сайт юг трансфер в браузере',
    'Открой, пожалуйста, проект Юг-Трансфер',
    'Юг-Трансфер, открой проект',
    'Открой Юг-Трансфер',
    // Synonyms added with the catalogue: the same intent, not another handler.
    'Перейди на Юг-Трансфер',
    'Перейди в проект Юг-Трансфер',
    'Зайди в проект Юг-Трансфер',
    'Зайдите на сайт Юг-Трансфер',
    'Джарвис, перейди на платформу юг трансфер',
    'Юг-Трансфер, перейди в проект',
  ]) {
    assert.deepEqual(parseCommand(said), YUG, said)
    assert.equal(isOpenProject(said), true, said)
  }
})

test('the name as the recogniser writes it: the heard forms all reach the same project', () => {
  for (const name of ['Юг-Трансфер', 'юг трансфер', 'югтрансфер', 'Юк-Трансфер', 'юх трансфер', 'ю в трансфер', 'ю г трансфер', 'юв трансфер', 'Ю-трансфер', 'UG Transfer', 'Yug Transfer', 'youthtransfer', 'Youth Transfer', 'юг трансфера']) {
    assert.deepEqual(parseCommand(`Открой проект ${name}`), YUG, name)
  }
})

test('a project is not any word that looks like it', () => {
  for (const said of [
    'Открой трансфер',
    'Открой проект трансфер',
    'Открой проект юг',
    'Открой проект youth',
    'Открой проект Юг-Трансформер',
    'Открой проект Сочи-Трансфер',
    'Открой проект Ютуб',
    'Перейди на трансфер',
  ]) {
    assert.equal(parseCommand(said), null, said)
  }
})

test('the bare verb, other apps, other verbs and questions are not it', () => {
  for (const said of [
    'Открой проект',
    'Перейди в проект',
    'Зайди на сайт',
    'Перейди в блокнот',
    'Юг-Трансфер, перейди в блокнот',
    'Юг-Трансфер, закрой проект',
    'Закрой проект Юг-Трансфер',
    'Верни меня в Юг-Трансфер',
    'Что такое проект Юг-Трансфер?',
    'Расскажи про Юг-Трансфер',
    'Открой проект Юг-Трансфер и покажи файлы',
    'Юг-Трансфер',
    'Который час?',
    'Хватит',
  ]) {
    assert.equal(parseCommand(said), null, said)
    assert.equal(isOpenProject(said), false, said)
  }
})

test('his name in front, in any of its heard forms, changes nothing', () => {
  for (const address of ['Джарвис', 'джарлиз', 'Джарез', 'джарвис джарвис', 'Jarvis']) {
    assert.deepEqual(parseCommand(`${address}, открой проект юх трансфер`), YUG, address)
    assert.equal(parseCommand(`${address}, открой проект`), null, address)
  }
})

test('case, punctuation, ё and fillers do not matter', () => {
  for (const said of ['ОТКРОЙ ПРОЕКТ ЮГ-ТРАНСФЕР!!!', '  открой   проект... юг—трансфер  ', 'Ну, открой проект юг трансфер, сэр', 'А открой проект Юг-Трансфер пожалуйста']) {
    assert.deepEqual(parseCommand(said), YUG, said)
  }
})

test('normalizeCommand: the form the patterns read', () => {
  assert.equal(normalizeCommand('Джарвис, открой проект Юг-Трансфер!'), 'открой проект юг трансфер')
  assert.equal(normalizeCommand('джарлиз  ОТКРОЙ, пожалуйста'), 'открой')
  assert.equal(normalizeCommand(''), '')
})

test('the phrase is read, never run: nothing in it reaches a pattern as code', () => {
  for (const said of ['открой проект (?:юг трансфер', 'открой проект юг трансфер$(rm -rf)', '.*', '\\']) {
    assert.doesNotThrow(() => parseCommand(said), said)
  }
  assert.equal(parseCommand('открой проект .* трансфер'), null)
})

test('the parser has no habits of its own: every project of the catalogue is found, nothing else', () => {
  for (const [id, p] of Object.entries(PROJECTS)) {
    assert.deepEqual(parseCommand(`открой проект ${p.label}`), { intent: 'open-project', project: id })
  }
  const code = readFileSync(new URL('../src/lib/intents.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(code, /\beval\(|new Function|window\.|fetch\(|localStorage|document\./, 'a pure parser')
})

test('every dash between the two words reads the same', () => {
  for (const dash of ['-', '‐', '‑', '–', '—', '−', ' ', '']) {
    assert.deepEqual(parseCommand(`Открой проект Юг${dash}Трансфер`), YUG, JSON.stringify(dash))
  }
})
