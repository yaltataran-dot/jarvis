import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePanelCommand, parsePanelSequence, resolvePanelSection, parseCommand, INTENT_PARAMS } from '../src/lib/intents.ts'
import { drivePanel, sayDriven, LOOK_MS, type PanelIo, type PanelView } from '../src/lib/panelDrive.ts'
import { panelMessage } from '../src/ui/panelMessages.ts'
import { createRegistryLoader, describeSections, panelFrameBase, panelFrameUrl, parseRegistry } from '../src/lib/panelRegistry.ts'

/** The registry as the panel publishes it (its src/sections.ts, built into registry.json). */
const RAW = {
  v: 1,
  project: { id: 'yug-transfer', title: 'Юг-Трансфер', kind: 'Панель управления', aliases: ['юг трансфер', 'проект'] },
  sections: [
    { path: '/', title: 'Обзор', menu: true, aliases: ['главная', 'главную страницу'] },
    { path: '/agents', title: 'Агенты', menu: true, aliases: ['агентов'] },
    {
      path: '/instagram', title: 'Instagram', short: 'Instagram', menu: true, aliases: ['инстаграм', 'инсту'],
      tabs: [
        { id: 'video', title: 'Видео', aliases: ['видео', 'ролики'] },
        { id: 'photo', title: 'Фото', aliases: ['фото', 'фотографии'] },
        { id: 'history', title: 'История', aliases: ['история публикаций'] },
        { id: 'connect', title: 'Подключение', aliases: ['подключение инстаграма'] },
        { id: 'stats', title: 'Статистика', aliases: ['статистика инстаграма', 'аналитика'] },
      ],
    },
    { path: '/dispatcher', title: 'Диспетчер', short: 'Диспетч.', menu: true, aliases: ['диспетчерская', 'заказы'] },
    { path: '/tree', title: 'Древо проекта', short: 'Древо', menu: true, aliases: ['дерево проекта', 'древо'] },
    { path: '/tasks', title: 'Задачи и журнал', short: 'Задачи', menu: true, aliases: ['задачи', 'журнал'] },
    { path: '/settings', title: 'Настройки', short: 'Настр.', menu: true, aliases: [] },
    { path: '/content', title: 'Контент', menu: false, aliases: [] },
  ],
}
const REG = parseRegistry(RAW)!
const closed = { open: false }
const up = { open: true }
const sec = (said: string, o = closed) => {
  const c = parsePanelCommand(said, REG, o)
  return c?.kind === 'section' ? `${c.path}${c.tab ? `#${c.tab}` : ''}` : c?.kind ?? null
}

test('open and close the panel, in the ways it is said', () => {
  for (const s of ['Открой панель управления', 'Джарвис, открой панель', 'покажи панель', 'Верни панель управления'])
    assert.deepEqual(parsePanelCommand(s, REG, closed), { kind: 'open' }, s)
  for (const s of ['Закрой панель', 'Закрой панель управления', 'убери панель', 'сверни проект', 'Вернись к ядру', 'назад к ядру', 'Джарвис, вернись к ядру', 'покажи ядро'])
    assert.deepEqual(parsePanelCommand(s, REG, up), { kind: 'close' }, s)
  // «Открой проект Юг-Трансфер» stays the catalogue's open-project, which also puts the panel up.
  assert.equal(parseCommand('Открой проект Юг-Трансфер')?.intent, 'open-project')
})

test('the bare «закрой» is the panel’s only while it is up', () => {
  assert.equal(sec('Закрой', up), 'close')
  assert.equal(sec('Закрой', closed), null)
})

test('every section of the registry opens by its title, its short label or another name, in any case', () => {
  const cases: Array<[string, string]> = [
    ['Открой обзор', '/'], ['Открой главную страницу', '/'],
    ['Открой агентов', '/agents'], ['Перейди в раздел агенты', '/agents'], ['Открой инстаграм', '/instagram'], ['Открой Instagram', '/instagram'],
    ['Зайди в инстаграм', '/instagram'], ['Перейди в раздел диспетчер', '/dispatcher'], ['Открой заказы', '/dispatcher'],
    ['Открой древо проекта', '/tree'], ['Открой дерево проекта', '/tree'], ['Открой задачи и журнал', '/tasks'], ['Открой журнал', '/tasks'],
    ['Открой настройки', '/settings'], ['Перейди в настройки', '/settings'], ['Открой контент', '/content'],
    ['Открой раздел Instagram в панели управления Юг-Трансфер', '/instagram'], ['Открой настройки в панели', '/settings'],
  ]
  for (const [s, path] of cases) assert.equal(sec(s), path, s)
})

test('a tab is opened with its section, or alone when it is one section’s only and asked for as a tab or with the panel up', () => {
  assert.equal(sec('Открой статистику инстаграма'), '/instagram#stats')
  assert.equal(sec('Открой вкладку фото в инстаграме'), '/instagram#photo')
  assert.equal(sec('Открой вкладку статистика'), '/instagram#stats')
  assert.equal(sec('Открой статистику', up), '/instagram#stats')
  assert.equal(sec('Покажи историю публикаций', up), '/instagram#history')
  assert.equal(sec('Открой статистику'), null, 'panel down, not asked as a tab: the model may mean another statistic')
})

test('phrases that are not the panel’s stay the model’s', () => {
  for (const s of ['Открой задачи на завтра', 'Открой блокнот', 'Покажи статистику сайта', 'Открой', 'Какая погода', 'Закрой окно браузера'])
    for (const o of [closed, up]) assert.equal(parsePanelCommand(s, REG, o), null, `${s} ${o.open ? '(panel up)' : ''}`)
  // «Покажи …» without «раздел»: a question for the model (the dispatcher's orders read aloud) while the panel is down;
  // with the panel up on screen, it is the panel's section.
  assert.equal(sec('Покажи заказы', closed), null)
  assert.equal(sec('Покажи заказы', up), '/dispatcher')
  assert.equal(sec('Покажи раздел заказы', closed), '/dispatcher')
})

test('what is in the panel is said from the registry, menu sections only, in order', () => {
  assert.equal(sec('Какие разделы есть в панели'), 'list')
  assert.equal(sec('Что есть в панели управления'), 'list')
  assert.equal(describeSections(REG), 'В панели управления Юг-Трансфер: Обзор, Агенты, Instagram, Диспетчер, Древо проекта, Задачи и журнал, Настройки.')
})

test('a section the panel adds is understood with nothing written for it here', () => {
  const more = parseRegistry({ ...RAW, sections: [...RAW.sections, { path: '/finance', title: 'Финансы', menu: true, aliases: ['бухгалтерия'] }] })!
  assert.deepEqual(parsePanelCommand('Открой финансы', more, closed), { kind: 'section', path: '/finance', title: 'Финансы', tab: null, tabTitle: null })
  assert.equal(parsePanelCommand('Перейди в бухгалтерию', more, closed)?.kind, 'section')
  assert.equal(parsePanelCommand('Открой финансы', REG, closed), null, 'not there yet: not understood')
  assert.match(describeSections(more), /Финансы\.$/)
})

test('the voice-alias contract is unchanged: panel commands are not new saved intents', () => {
  assert.deepEqual(Object.keys(INTENT_PARAMS), ['open-project'])
})

test('the registry is data: a wrong shape, a bad path or id is dropped', () => {
  assert.equal(parseRegistry(null), null)
  assert.equal(parseRegistry({ v: 2, project: RAW.project, sections: [] }), null)
  assert.equal(parseRegistry({ v: 1, project: { id: 'Bad Id', title: 'x' }, sections: [] }), null)
  const r = parseRegistry({
    v: 1, project: RAW.project,
    sections: [
      { path: 'javascript:alert(1)', title: 'x' }, { path: '/ok', title: '' }, { path: '/ok', title: 'Ок', tabs: [{ id: 'BAD ID', title: 't' }, { id: 'good', title: 'Хорошо' }] },
      { path: '/ok', title: 'Дубль' }, { path: '//evil.example/x', title: 'x' },
    ],
  })!
  assert.deepEqual(r.sections.map((s) => s.path), ['/ok'])
  assert.deepEqual(r.sections[0].tabs.map((t) => t.id), ['good'])
  assert.equal(REG.sections.find((s) => s.path === '/dispatcher')?.short, 'Диспетч')
})

test('the panel is shown over the core only from this same site', () => {
  const here = { href: 'https://jarvis.example.invalid/', origin: 'https://jarvis.example.invalid' }
  assert.equal(panelFrameBase('https://jarvis.example.invalid/yug-transfer/', here)?.href, 'https://jarvis.example.invalid/yug-transfer/')
  assert.equal(panelFrameBase('/yug-transfer', here)?.href, 'https://jarvis.example.invalid/yug-transfer/')
  assert.equal(panelFrameBase('https://other.example/yug-transfer/', here), null)
  assert.equal(panelFrameBase('javascript:alert(1)', here), null)
  assert.equal(panelFrameBase(undefined, here), null)
  const base = panelFrameBase('https://jarvis.example.invalid/yug-transfer/', here)!
  assert.equal(panelFrameUrl(base), 'https://jarvis.example.invalid/yug-transfer/?host=jarvis')
  assert.equal(panelFrameUrl(base, '/instagram', 'stats'), 'https://jarvis.example.invalid/yug-transfer/instagram?host=jarvis&tab=stats')
})

test('the registry is read once, kept, and read again only after a failure', async () => {
  const base = new URL('https://jarvis.example.invalid/yug-transfer/')
  const asked: string[] = []
  let fail = true
  const loader = createRegistryLoader(base, async (url) => {
    asked.push(url)
    if (fail) throw new Error('down')
    return RAW
  })
  assert.equal(await loader.load(), null)
  fail = false
  const [a, b] = await Promise.all([loader.load(), loader.load()])
  assert.ok(a && a === b)
  await loader.load()
  assert.deepEqual(asked, ['https://jarvis.example.invalid/yug-transfer/registry.json', 'https://jarvis.example.invalid/yug-transfer/registry.json'])
  assert.equal(await createRegistryLoader(null).load(), null)
})

// -- several steps in one phrase, carried out and confirmed --------------------

const seq = (said: string, o = closed) => parsePanelSequence(said, REG, o)?.map((c) => (c.kind === 'section' ? `${c.path}${c.tab ? `#${c.tab}` : ''}` : c.kind)) ?? null

test('the phrase of the live test: open, Instagram statistics, back to the core — in that order', () => {
  for (const s of [
    'открой панель юг трансфер проверь статистику инстаграм и вернись к ядру',
    'Джарвис, открой панель Юг-Трансфер, проверь статистику Инстаграм и вернись к ядру.',
    'Открой панель управления, потом открой статистику инстаграма, а затем вернись к ядру',
  ])
    assert.deepEqual(seq(s), ['open', '/instagram#stats', 'close'], s)
})

test('compound phrases: joined by «и», «потом», «затем», commas or nothing; a step without its verb takes «открой»', () => {
  assert.deepEqual(seq('открой панель и перейди в диспетчер'), ['open', '/dispatcher'])
  assert.deepEqual(seq('открой проект юг трансфер и открой агентов'), ['open', '/agents'])
  assert.deepEqual(seq('Открой инстаграм, а потом вкладку фото'), ['/instagram', '/instagram#photo'])
  assert.deepEqual(seq('открой панель управления затем настройки потом закрой'), ['open', '/settings', 'close'])
  assert.deepEqual(seq('открой настройки и какие разделы есть в панели'), ['/settings', 'list'])
  assert.deepEqual(seq('вернись назад к ядру', up), ['close'])
  // one step is the step alone, as before
  assert.deepEqual(seq('Открой панель управления'), ['open'])
  assert.deepEqual(seq('открой статистику инстаграма'), ['/instagram#stats'])
})

test('«проверь» and «посмотри» are the panel’s only as part of a panel request or with the panel up', () => {
  assert.equal(seq('проверь статистику инстаграм'), null)
  assert.equal(seq('проверь заказы'), null)
  assert.deepEqual(seq('проверь статистику инстаграм', up), ['/instagram#stats'])
  assert.deepEqual(seq('посмотри раздел заказы'), ['/dispatcher'])
})

test('a phrase with any part that is not the panel’s goes to the model whole', () => {
  for (const s of ['открой панель и расскажи анекдот', 'открой панель и какая погода в ялте', 'проверь почту и открой панель', 'открой блокнот и закрой панель'])
    assert.equal(seq(s), null, s)
})

test('the model names sections in words or by address; unknown names find nothing', () => {
  assert.deepEqual(resolvePanelSection(REG, 'инстаграм', 'статистика'), { path: '/instagram', title: 'Instagram', tab: 'stats', tabTitle: 'Статистика' })
  assert.deepEqual(resolvePanelSection(REG, 'Instagram', 'stats'), { path: '/instagram', title: 'Instagram', tab: 'stats', tabTitle: 'Статистика' })
  assert.deepEqual(resolvePanelSection(REG, '/dispatcher', null), { path: '/dispatcher', title: 'Диспетчер', tab: null, tabTitle: null })
  assert.equal(resolvePanelSection(REG, 'диспетчерская', null)?.path, '/dispatcher')
  assert.equal(resolvePanelSection(REG, null, 'фото')?.path, '/instagram')
  assert.equal(resolvePanelSection(REG, 'бухгалтерия', null), null)
  assert.equal(resolvePanelSection(REG, 'инстаграм', 'сторис'), null)
})

test('the panel says whether it is signed in with each route; anything else is not the panel’s', () => {
  const m = (x: object) => panelMessage({ source: 'yug-panel', v: 1, ...x })
  assert.deepEqual(m({ type: 'route', path: '/instagram', tab: 'stats', signedIn: false }), { type: 'route', path: '/instagram', tab: 'stats', signedIn: false })
  assert.deepEqual(m({ type: 'route', path: '/', tab: null }), { type: 'route', path: '/', tab: null, signedIn: null })
  assert.deepEqual(m({ type: 'ready' }), { type: 'ready' })
  assert.equal(panelMessage({ source: 'other', v: 1, type: 'ready' }), null)
})

/** A stand-in panel: the steps go to it as to the store, and it answers (or not) as the frame would. */
function fakePanel({ answers = true, signedIn = true, loadMs = 5 }: { answers?: boolean; signedIn?: boolean; loadMs?: number } = {}) {
  let v: PanelView = { open: false, ready: false, at: null, signedIn: null }
  const listeners = new Set<() => void>()
  const set = (p: Partial<PanelView>) => {
    v = { ...v, ...p }
    for (const l of [...listeners]) l()
  }
  const log: string[] = []
  const paused: number[] = []
  const io: PanelIo = {
    view: () => v,
    open: (to) => {
      log.push(to ? `open ${to.path}${to.tab ? `#${to.tab}` : ''}` : 'open')
      set({ open: true })
      if (!answers) return
      setTimeout(() => {
        set({ ready: true })
        if (to) set({ at: { path: to.path, tab: to.tab }, signedIn })
        else if (!v.at) set({ at: { path: '/', tab: null }, signedIn })
      }, v.ready ? 1 : loadMs)
    },
    close: () => {
      log.push('close')
      set({ open: false })
    },
    waitFor: (ok, ms) =>
      new Promise((resolve) => {
        if (ok(v)) return resolve(true)
        const l = () => {
          if (!ok(v)) return
          listeners.delete(l)
          clearTimeout(t)
          resolve(true)
        }
        listeners.add(l)
        const t = setTimeout(() => {
          listeners.delete(l)
          resolve(false)
        }, Math.min(ms, 60))
      }),
    pause: async (ms) => {
      paused.push(ms)
    },
  }
  return { io, log, paused, view: () => v }
}

test('each step waits for the panel; he says what it did, and only that', async () => {
  const p = fakePanel()
  const steps = parsePanelSequence('открой панель юг трансфер проверь статистику инстаграм и вернись к ядру', REG, closed)!.filter((c) => c.kind !== 'list') as never
  const done = await drivePanel(steps, p.io)
  assert.deepEqual(done.map((r) => [r.kind, r.ok]), [['open', true], ['section', true], ['close', true]])
  assert.deepEqual(p.log, ['open', 'open /instagram#stats', 'close'])
  // the statistics stay on screen a moment before the core comes back
  assert.deepEqual(p.paused, [LOOK_MS])
  assert.equal(p.view().open, false)
  assert.equal(sayDriven(done, 3), 'Открыл «Статистика» в разделе «Instagram». Вернулся к ядру.')
})

test('a panel that never answers: nothing is claimed, and the rest is not done', async () => {
  const p = fakePanel({ answers: false })
  const done = await drivePanel([{ kind: 'open' }, { kind: 'section', path: '/settings', title: 'Настройки', tab: null, tabTitle: null }, { kind: 'close' }], p.io)
  assert.deepEqual(done.map((r) => [r.kind, r.ok]), [['open', false]])
  assert.equal(sayDriven(done, 3), 'Панель управления не ответила, она не открылась. Остальное не выполнял.')
  assert.doesNotMatch(sayDriven(done, 3), /Открыл|Вернулся/)
})

test('a section behind the panel’s sign-in is not «opened»: he says it asks to sign in, and does not sign in', async () => {
  const p = fakePanel({ signedIn: false })
  const done = await drivePanel([{ kind: 'section', path: '/instagram', title: 'Instagram', tab: 'stats', tabTitle: 'Статистика' }, { kind: 'close' }], p.io)
  assert.equal(done[0].ok, false)
  assert.equal(done.length, 1)
  assert.match(sayDriven(done, 2), /просит войти.*я за вас не вхожу.*Остальное не выполнял/)
})

test('open when already open, close when already closed: said as such, nothing waits', async () => {
  const p = fakePanel()
  assert.equal(sayDriven(await drivePanel([{ kind: 'close' }], p.io), 1), 'Панель управления уже закрыта.')
  await drivePanel([{ kind: 'open' }], p.io)
  assert.equal(sayDriven(await drivePanel([{ kind: 'open' }], p.io), 1), 'Панель управления уже открыта.')
  assert.equal(sayDriven(await drivePanel([{ kind: 'close' }], p.io), 1), 'Вернулся к ядру.')
})
