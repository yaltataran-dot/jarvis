import { test } from 'node:test'
import assert from 'node:assert/strict'
import { asksForWriting, asksToSee } from '../bridge/visual.mjs'

// Owner TZ 06.12.2026: a text, spec, prompt, document or code asked for is given in writing, ready to copy.
test('a request for a written result lets the copyable blade up', () => {
  for (const t of ['Джарвис, пришли текст письма', 'напиши ТЗ для Кодекса', 'дай промпт для картинки', 'скинь код скрипта',
    'подготовь техническое задание на панель', 'отправь мне документ целиком', 'Сформируй инструкцию по откату']) {
    assert.ok(asksForWriting(t), t)
    assert.ok(asksToSee(t), t)
  }
})

test('ordinary talk does not open it', () => {
  for (const t of ['какая погода в Москве', 'отправь письмо Ивану', 'как дела', 'код ошибки был какой', 'напиши Ивану что я опоздаю', 'дай подумать']) {
    assert.equal(asksForWriting(t), false, t)
  }
})
