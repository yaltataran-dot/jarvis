import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { SAY, isMobileDevice, LEAVE_MS, LEAVE_REDUCED_MS, isOpenProject, openProject, planOpen, SPEECH_WAIT_MS, whenSpoken } from '../src/lib/projectOpen.ts'

const OPEN = [
  'Открой проект Юг-Трансфер',
  'Джарвис, открой проект Юг-Трансфер',
  'Джарвис, открой проект Юг-Трансфер.',
  'Юг-Трансфер, открой проект Юг-Трансфер',
  'открой проект юг трансфер',
  'Открой проект «Юг-Трансфер», пожалуйста',
  'открой Юг-Трансфер',
  'Открой югтрансфер',
  'Откройте проект Юг-Трансфер',
  'Открой мне проект Юг-Трансфер',
  'Открой платформу Юг-Трансфер',
  'Открой панель Юг-Трансфер',
  'Открой панель управления Юг-Трансфер',
  'Открой веб-панель Юг-Трансфер',
  'Открой сайт Юг-Трансфер',
  'Покажи проект Юг-Трансфер',
  'Открой проект Юг-Трансфер в браузере',
  'Ну открой проект Юг-Трансфер',
  // The name first, then the verb and «проект»: the project spoken of (scenario B).
  'Юг-Трансфер, открой проект',
  'Юг-Трансфер, открой проект.',
  'Джарвис, Юг-Трансфер, открой проект',
  'юг трансфер открой проект',
  'Югтрансфер, покажи проект',
  'Юг-Трансфер, открой проект, пожалуйста',
  // As Deepgram heard it on jarvis.example.invalid (20.10.2026): «Юг» as «ю в». It went to the model.
  'открой проект ю в трансфер',
  'Джарвис, открой проект ю в трансфер',
  'ю в трансфер, открой проект',
  'Открой проект Юк-Трансфер',
  'открой проект ю г трансфер',
  'открой проект юв трансфер',
  'Открой проект Ю-трансфер',
  'Открой проект UG Transfer',
  'открой проект юг трансфера',
  'Запусти проект Юг-Трансфер',
  'Юг-Трансфер, запусти проект',
  'Открой, пожалуйста, проект Юг-Трансфер',
  // As heard on jarvis.example.invalid at 08:27 and 08:29 (20.10.2026): both went to the model.
  'джарлиз открой проект юх трансфер',
  'Джарлиз, открой проект юх трансфер',
  'открой проект youthtransfer',
  'Открой проект Youth Transfer',
  'Джарез, открой проект Юг-Трансфер',
  'Джарлиз, Юг-Трансфер, открой проект',
]

const NOT = [
  // The model's, as before.
  'Открой проект',
  'Джарвис, открой проект',
  'Джарвис, открой проводник',
  'Юг-Трансфер, открой блокнот',
  'Юг-Трансфер, открой папку проекта',
  'Юг-Трансфер, закрой проект',
  'Юг-Трансфер, открой проект и покажи файлы',
  'Юг-Трансфер, что такое проект?',
  'Открой калькулятор',
  'Юг-Трансфер',
  'Юг-Трансфер, который час?',
  'Что такое проект Юг-Трансфер?',
  'Расскажи про проект Юг-Трансфер',
  'Открой папку проекта Юг-Трансфер и покажи файлы',
  'Закрой проект Юг-Трансфер',
  'Включи музыку',
  'Запиши встречу завтра в 15:00',
  // The misheard name widens the platform's name only, not what counts as the command.
  'Что такое проект ю в трансфер?',
  'Открой трансфер',
  'Открой проект трансфер',
  'Запусти проект',
  'Запусти музыку',
  'Ю в трансфер, открой блокнот',
  // His misheard name in front changes nothing about what counts as the command.
  'Джарлиз, открой проект',
  'джарлиз',
  'Джарлиз, что такое проект юх трансфер?',
  'Джарез, открой блокнот',
  'Открой проект youth',
]

test('«открой проект Юг-Трансфер» and its near forms are the command', () => {
  for (const said of OPEN) assert.equal(isOpenProject(said), true, said)
})

test('anything else is not: the name alone, the bare «открой проект», other apps, questions', () => {
  for (const said of NOT) assert.equal(isOpenProject(said), false, said)
})

test('no address set: said so, nothing opened', () => {
  assert.deepEqual(planOpen(undefined, { mobile: false }), { kind: 'refuse', say: SAY.unset })
  assert.deepEqual(planOpen('', { mobile: false }), { kind: 'refuse', say: SAY.unset })
})

test('an address that is not http or https is refused as wrong', () => {
  for (const raw of ['127.0.0.1:4310', 'не адрес', 'javascript:alert(1)', 'file:///C:/Users', 'ftp://127.0.0.1/']) {
    assert.deepEqual(planOpen(raw, { mobile: false }), { kind: 'refuse', say: SAY.invalid }, raw)
  }
})

test('on the computer the configured address is opened', () => {
  assert.deepEqual(planOpen('http://127.0.0.1:4310', { mobile: false }), { kind: 'open', url: 'http://127.0.0.1:4310/' })
  assert.deepEqual(planOpen('https://ug.example.ru/', { mobile: false }), { kind: 'open', url: 'https://ug.example.ru/' })
})

test('on a phone a loopback address is not opened; a real host is', () => {
  for (const raw of ['http://127.0.0.1:4310', 'http://localhost:4310', 'http://[::1]:4310']) {
    assert.deepEqual(planOpen(raw, { mobile: true }), { kind: 'refuse', say: SAY.phone }, raw)
  }
  assert.deepEqual(planOpen('https://ug.example.ru', { mobile: true }), { kind: 'open', url: 'https://ug.example.ru/' })
})

test('phones and tablets are told apart from computers', () => {
  const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
  assert.equal(isMobileDevice({ userAgent: WIN, maxTouchPoints: 0 }), false)
  assert.equal(isMobileDevice({ userAgent: WIN, maxTouchPoints: 10 }), false, 'a touch-screen laptop is a computer')
  assert.equal(isMobileDevice({ userAgent: MAC, maxTouchPoints: 0 }), false)
  assert.equal(isMobileDevice({ userAgent: MAC, maxTouchPoints: 5 }), true, 'iPadOS under a Mac name')
  assert.equal(isMobileDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36' }), true)
  assert.equal(isMobileDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }), true)
  assert.equal(isMobileDevice({ userAgent: WIN, userAgentData: { mobile: true } }), true)
})

/** A page that records what it was told to do: where the tab went, and what was scheduled. */
const page = () => {
  const went: string[] = []
  const timers: Array<{ run: () => void; ms: number }> = []
  return {
    went,
    timers,
    nav: { assign: (url: string) => void went.push(url) },
    later: (run: () => void, ms: number) => void timers.push({ run, ms }),
    // A new tab would be a window.open: any call fails the test.
    open: () => assert.fail('no new tab may be opened'),
  }
}

test('the command, whole: this tab goes to the configured address after the fade — once, and not before', () => {
  const pg = page()
  const r = openProject('https://jarvis.example.invalid/yug-transfer/', { mobile: false, nav: pg.nav, later: pg.later })
  assert.deepEqual(r, { result: 'going', say: SAY.opened, url: 'https://jarvis.example.invalid/yug-transfer/' })
  assert.deepEqual(pg.went, [], 'the fade first')
  assert.equal(pg.timers.length, 1)
  assert.equal(pg.timers[0].ms, LEAVE_MS)
  assert.ok(LEAVE_MS > 0 && LEAVE_MS <= 1500, 'a short fade')
  pg.timers[0].run()
  assert.deepEqual(pg.went, ['https://jarvis.example.invalid/yug-transfer/'], 'the configured address, and only it')
})

test('the command, whole: asked for less motion, the same hand-over after a shorter wait', () => {
  const pg = page()
  openProject('https://jarvis.example.invalid/yug-transfer/', { mobile: false, reducedMotion: true, nav: pg.nav, later: pg.later })
  assert.equal(pg.timers[0].ms, LEAVE_REDUCED_MS)
  assert.ok(LEAVE_REDUCED_MS < LEAVE_MS)
  pg.timers[0].run()
  assert.deepEqual(pg.went, ['https://jarvis.example.invalid/yug-transfer/'])
})

test("the fade ends in the platform's page colour, and uses opacity only", () => {
  const css = src('src/index.css')
  const block = css.slice(css.indexOf('.project-leave {'), css.indexOf('@media (prefers-reduced-motion: reduce) { .project-leave'))
  assert.match(block, /--leave-bg: #111316;/)
  assert.match(block, /@keyframes project-leave-in { from { opacity: 0; } to { opacity: 1; } }/)
})

test('the command, whole: refused — no address, a phone on a loopback address, a wrong address — goes nowhere', () => {
  const pg = page()
  const o = { nav: pg.nav, later: pg.later }
  assert.deepEqual(openProject(undefined, { mobile: false, ...o }), { result: 'refused', say: SAY.unset, url: null })
  assert.deepEqual(openProject('http://127.0.0.1:4310', { mobile: true, ...o }), { result: 'refused', say: SAY.phone, url: null })
  assert.deepEqual(openProject('file:///C:/', { mobile: false, ...o }), { result: 'refused', say: SAY.invalid, url: null })
  assert.deepEqual(pg.timers, [])
  assert.deepEqual(pg.went, [])
})

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

test('the address comes from the configuration (VITE_YUG_URL), with no default, and is what the page goes to', () => {
  assert.match(src('src/config.ts'), /^export const YUG_URL = str\(import\.meta\.env\.VITE_YUG_URL\)\r?$/m)
  const app = src('src/App.tsx')
  assert.match(app, /openProject\(YUG_URL, \{/)
  assert.match(app, /nav: window\.location,/)
  assert.match(app, /if \(store\.getState\(\)\.projectGoing\) return/, 'asked again on its way: not twice')
})

test('no new tab, no pop-up, no button, no app launch: the page and the fade only', () => {
  const code = src('src/lib/projectOpen.ts').replace(/\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(code, /window\.open|\.open\(|_blank|pc_open_app/)
  const app = src('src/App.tsx')
  const turn = app.slice(app.indexOf('const projectTurn'), app.indexOf('// -- calendar'))
  assert.doesNotMatch(turn, /window\.open|_blank|pc_open_app/)
  const hud = src('src/ui/Hud.tsx')
  assert.doesNotMatch(hud, /project-link|Открыть Юг-Трансфер|projectLink/)
  assert.match(hud, /className="project-leave"/)
})

test('a relative address is the platform on the page\'s own site; nothing else without a scheme is', () => {
  const base = 'https://jarvis.example.invalid/'
  assert.deepEqual(planOpen('/yug/', { mobile: true, base }), { kind: 'open', url: 'https://jarvis.example.invalid/yug/' })
  assert.deepEqual(planOpen('/yug/', { mobile: false }), { kind: 'refuse', say: SAY.invalid }, 'no base, no address')
  // On a page served from this computer, a relative address is loopback too: not on a phone.
  assert.deepEqual(planOpen('/yug/', { mobile: true, base: 'http://127.0.0.1:5173/' }), { kind: 'refuse', say: SAY.phone })
  for (const raw of ['127.0.0.1:4310', 'yug', '//evil.example/', 'ug.jarvis.example.invalid']) {
    assert.deepEqual(planOpen(raw, { mobile: false, base }), { kind: 'refuse', say: SAY.invalid }, raw)
  }
})

test('the tab does not leave in the middle of the spoken confirmation: it goes when the phrase has ended, or at the cap', async () => {
  // Production, 2026-10-21: the 2.0 s phrase was cut at 0.9 s, when the fade's timer ran out.
  const timers: { run: () => void; ms: number }[] = []
  const later = (run: () => void, ms: number) => void timers.push({ run, ms })
  let end!: () => void
  const spoken = new Promise<void>((r) => (end = r))
  const order: string[] = []
  void whenSpoken(spoken, SPEECH_WAIT_MS, later).then(() => order.push('go'))
  await Promise.resolve()
  assert.deepEqual(order, [], 'still speaking: the tab stays')
  end()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, ['go'], 'spoken: the tab goes')
  assert.equal(timers[0].ms, SPEECH_WAIT_MS)
  assert.ok(SPEECH_WAIT_MS >= 3000 && SPEECH_WAIT_MS <= 8000, 'long enough for the phrase, never for good')
})

test('a voice that never ends does not strand the tab: the cap sends it', async () => {
  const timers: { run: () => void; ms: number }[] = []
  const order: string[] = []
  void whenSpoken(new Promise(() => {}), SPEECH_WAIT_MS, (run, ms) => void timers.push({ run, ms })).then(() => order.push('go'))
  await Promise.resolve()
  assert.deepEqual(order, [])
  timers[0].run()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, ['go'])
})

test('a speech that fails (or is cut) still lets the tab go', async () => {
  const order: string[] = []
  void whenSpoken(Promise.reject(new Error('tts down')), SPEECH_WAIT_MS, () => {}).then(() => order.push('go'))
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(order, ['go'])
})

test('wiring: the navigation waits for the confirmation, and is released however the turn ends', () => {
  const app = src('src/App.tsx')
  const turn = app.slice(app.indexOf('const projectTurn'), app.indexOf('// -- calendar'))
  assert.match(turn, /whenSpoken\(spoken, SPEECH_WAIT_MS,/)
  assert.match(turn, /try \{\s+await localTurn\(lead \? `\$\{lead\} \$\{r\.say\}` : r\.say, t, said\)\s+\} finally \{\s+spokenDone\(\)\s+\}/)
  // The fade still runs from the moment of the command: only the leaving waits.
  assert.match(turn, /store\.getState\(\)\.setProjectGoing\(r\.url\)/)
})
